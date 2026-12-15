import { createDirectCache } from '/shared/direct-cache.mjs';
import {
  buildDirectDiagnosticsReport,
  collectDirectPeerDiagnostics,
  createBandwidthLimiter,
  createDirectPeer,
  createDirectRetryController,
  fileContentTag,
  sanitizeDirectIceServers,
} from '/shared/direct-file.mjs';
import { createOriginSigner } from '/shared/direct-integrity.mjs';
import { createDirectSwarmManager } from '/shared/direct-swarm.mjs';

const MAX_SWARM_PEERS = 5;
const MAX_ORIGIN_PEERS = 6;
const HEARTBEAT_LEASE_MS = 16_000;
const PRELOAD_PREF_KEY = 'watchnight.preloadUpcoming';
const UPLOAD_LIMIT_PREF_KEY = 'watchnight.uploadLimitBps';
const DEFAULT_RETRY_OPTIONS = {
  maxRetries: 2,
  baseDelayMs: 1200,
  maxDelayMs: 5000,
  jitterMs: 250,
};

export const UPLOAD_LIMIT_PRESETS = [
  { label: 'Unlimited', bps: 0 },
  { label: '5 MB/s', bps: 5 * 1024 * 1024 },
  { label: '2 MB/s', bps: 2 * 1024 * 1024 },
  { label: '1 MB/s', bps: 1024 * 1024 },
  { label: '500 KB/s', bps: 512 * 1024 },
];

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${Math.max(0, Math.round(n))} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) {
    const mb = n / (1024 * 1024);
    return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1).replace(/\.0$/, '')} MB`;
  }
  const gb = n / (1024 * 1024 * 1024);
  return `${gb.toFixed(2).replace(/\.?0+$/, '')} GB`;
}

export function formatSpeed(bps) {
  const n = Number(bps) || 0;
  if (n < 1024) return '';
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB/s`;
  const mb = n / (1024 * 1024);
  return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} MB/s`;
}

export function formatUploadLimit(bps) {
  const n = Math.max(0, Math.floor(Number(bps) || 0));
  if (!n) return 'Unlimited';
  return formatSpeed(n) || 'Unlimited';
}

function loadPreloadPref() {
  try {
    return localStorage.getItem(PRELOAD_PREF_KEY) !== 'false';
  } catch {
    return true;
  }
}

function savePreloadPref(enabled) {
  try {
    localStorage.setItem(PRELOAD_PREF_KEY, enabled ? 'true' : 'false');
  } catch {}
}

function loadUploadLimitPref() {
  try {
    const raw = Number(localStorage.getItem(UPLOAD_LIMIT_PREF_KEY));
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  } catch {
    return 0;
  }
}

function saveUploadLimitPref(bps) {
  try {
    localStorage.setItem(UPLOAD_LIMIT_PREF_KEY, String(Math.max(0, Math.floor(Number(bps) || 0))));
  } catch {}
}

/**
 * Room-scoped private P2P swarm file-sharing coordinator.
 *
 * Separates:
 * - Room membership (server-authoritative live sockets and peerIds)
 * - File identity (room fileId + ephemeral per-share ECDSA P-256 originKey)
 * - Original sharing consent (per-file on origin sender)
 * - Peer contribution consent (explicit opt-in to upload verified pieces; separate from receive consent)
 * - Multiplexed peer connections (one bidirectional WebRTC PC per peer pair, bounded degree)
 * - Playback sessions (reader survives UbuPlayer decoder rebuilds & Watch Again)
 * - Temporary piece cache lifetime (purged on revocation, removal, kick or leave)
 */
export function mountDirect({
  client,
  player,
  supported,
  getRoomId,
  getLocalCopy,
  onPlayDirect,
  onLostDirect,
  onUpdate,
  status,
  retryOptions,
  peerOptions,
}) {
  const capable = Boolean(supported && typeof RTCPeerConnection === 'function');
  const retryController = createDirectRetryController({
    ...DEFAULT_RETRY_OPTIONS,
    ...(retryOptions || {}),
  });

  let roomId = '';
  let cache = null;
  let manager = null;
  let leaseTimer = null;
  let preloadEnabled = loadPreloadPref();
  let uploadLimitBps = loadUploadLimitPref();
  const uploadLimiter = createBandwidthLimiter(uploadLimitBps);

  // Room-level receive opt-in (set explicitly by Join & watch, Watch from sender, or Receive shared files).
  let receiveConsent = false;
  // Room-level upload contribution consent (ONLY set by explicit user consent; never implied by receiveConsent).
  let contributeConsent = false;
  // Last contribute value sent to the current room socket.
  let syncedContributePeerId = '';
  let syncedContributeValue = null;

  // Per-file receiver opt-out (set by Disconnect / Clear cached copy without disabling room consent).
  const declinedReceiveFiles = new Set();
  // Original sender consented files: fileId -> { fileId, shareId, file, size, contentTag, signer, active, pending }
  const senderShares = new Map();
  // Explicitly stopped fileIds (prevent stale snapshot reactivation until host shares again).
  const explicitlyStopped = new Set();
  const pendingStopShareIds = new Set();
  const stopRetryCounts = new Map();

  // Unified multiplexed peer links: remotePeerId -> { to, pair, shareId, peer, viewerName, isSwarm, initiator, role }
  const peers = new Map();
  // Sanitized failure snapshots by peerId so diagnostics retain terminal/reconnecting state after close.
  const lastFailuresByPeer = new Map();
  // Last known shares by fileId (to detect unexpected drops vs revocations)
  let lastShareMap = new Map();
  let playingDirectFileId = null;
  let lastStateMediaVersion = null;

  const state = () => client()?.getState();

  function activeIceConfig() {
    const iceServers = sanitizeDirectIceServers(state()?.directIce?.iceServers);
    return {
      iceServers,
      allowServerReflexive: iceServers.length > 0,
      iceMode: iceServers.length > 0 ? 'stun' : 'host-only',
    };
  }

  function notify() {
    onUpdate?.();
  }

  function allSharesFromState(st) {
    const list = [];
    if (Array.isArray(st?.directShares)) {
      for (const s of st.directShares) {
        if (s?.id && s?.fileId && (s?.source || s?.originKey || s?.swarm)) list.push(s);
      }
    } else if (st?.direct?.id && (st?.direct?.source || st?.direct?.originKey || st?.direct?.swarm)) {
      const fId = st.direct.fileId || st.media?.fileId || st.ending?.completed?.fileId;
      if (fId) list.push({ ...st.direct, fileId: fId });
    }
    return list;
  }

  function shareForFile(st, fileId) {
    if (!st || !fileId) return null;
    return allSharesFromState(st).find(s => s.fileId === fileId) || null;
  }

  function viewerNameFor(peerId, st = state()) {
    return st?.viewers?.find(v => v.peerId === peerId)?.name || 'Viewer';
  }

  function isOriginOfAnyActiveShare(myPeerId, shares) {
    return shares.some(s => s.source && s.source === myPeerId && !explicitlyStopped.has(s.fileId));
  }

  function acceptedIncompleteSharesForPeer(remotePeerId, st = state()) {
    if (!st || !remotePeerId) return [];
    const myPeerId = st.you?.peerId;
    const remoteViewer = st.viewers?.find(v => v.peerId === remotePeerId);
    return allSharesFromState(st).filter(s => {
      if (s.source === myPeerId) return false;
      if (declinedReceiveFiles.has(s.fileId)) return false;
      if (getLocalCopy?.(s.fileId)?.file instanceof File) return false;
      if (manager?.getFileStats(s.fileId)?.complete) return false;
      if (s.source === remotePeerId) return true;
      return Boolean(s.originKey && remoteViewer?.contributing);
    });
  }

  function ensureManager(nextRoomId) {
    if (manager && roomId === nextRoomId) return manager;
    if (manager) {
      void manager.close();
      manager = null;
      cache = null;
    }
    roomId = nextRoomId || '';
    if (!roomId) return null;
    cache = createDirectCache({ roomId });
    manager = createDirectSwarmManager({
      cache,
      roomId,
      localPeerId: state()?.you?.peerId || '',
      contributeEnabled: contributeConsent,
      preloadEnabled,
      onStats: notify,
    });
    return manager;
  }

  function currentLegacySenderSharesMap() {
    const map = new Map();
    for (const entry of senderShares.values()) {
      if (!explicitlyStopped.has(entry.fileId) && entry.active && entry.shareId && entry.file) {
        map.set(entry.shareId, {
          file: entry.file,
          size: entry.size,
          contentTag: entry.contentTag || '',
        });
      }
    }
    return map;
  }

  function syncLegacySenderPeers() {
    const shareMap = currentLegacySenderSharesMap();
    for (const link of [...peers.values()]) {
      if (link.isSwarm || link.role !== 'sender') continue;
      if (shareMap.size === 0) {
        closePeerLink(link, { notifyRemote: true });
      } else {
        link.peer?.setShares(shareMap);
      }
    }
  }

  function syncContributeCommand(st = state()) {
    const myPeerId = st?.you?.peerId;
    if (!myPeerId || !client()) return;
    if (syncedContributePeerId === myPeerId && syncedContributeValue === contributeConsent) return;
    // If server state already matches our desired state on this socket, record it without extra RPC.
    if (Boolean(st.you?.contributing) === contributeConsent) {
      syncedContributePeerId = myPeerId;
      syncedContributeValue = contributeConsent;
      return;
    }
    syncedContributePeerId = myPeerId;
    syncedContributeValue = contributeConsent;
    client()
      ?.requestCommand('file.contribute', { enabled: contributeConsent })
      .catch(() => {
        if (syncedContributePeerId === myPeerId) {
          syncedContributeValue = null;
        }
      });
  }

  function sendSignal(link, kind, sdp) {
    const st = state();
    if (!st || !link.shareId) return;
    client()
      ?.requestCommand('file.signal', {
        to: link.to,
        shareId: link.shareId,
        pair: link.pair,
        kind,
        ...(sdp ? { sdp } : {}),
      })
      .catch(err => {
        if (kind !== 'close') {
          if (peers.get(link.to) === link) {
            if (link.role === 'sender') {
              closePeerLink(link, { notifyRemote: false });
              return;
            }
            const staleRace = err?.status === 409 && /stale command/i.test(err?.message || '');
            handlePeerFailure(link, err?.message || 'Direct connection unavailable.', {
              code: staleRace ? 'stale-signal' : 'signal-rejected',
              stage: 'signaling',
              retryable: staleRace,
            });
          }
        }
      });
  }

  function closePeerLink(link, { notifyRemote = false, reason = '', failed = false, keepComplete = true } = {}) {
    if (peers.get(link.to) !== link) return;
    peers.delete(link.to);
    link.peer?.close();
    if (notifyRemote) sendSignal(link, 'close');
    manager?.detachPeer(link.to, { reason, keepComplete, failed });
    updateManagerRoomPeers();
    notify();
  }

  function updateManagerRoomPeers(st = state()) {
    if (!manager || !st) return;
    const myPeerId = st.you?.peerId || '';
    const contributorIds = (st.viewers || [])
      .filter(v => v.peerId && v.contributing)
      .map(v => v.peerId);
    if (contributeConsent && myPeerId && !contributorIds.includes(myPeerId)) {
      contributorIds.push(myPeerId);
    }
    const connectingIds = [];
    for (const [peerId, link] of peers.entries()) {
      if (!link.peer.isOpen && !link.peer.isClosed) connectingIds.push(peerId);
    }
    manager.setRoomPeers({ localPeerId: myPeerId, contributorIds, connectingIds });
  }

  function handlePeerFailure(link, message = 'Direct connection failed.', detail = null) {
    if (peers.get(link.to) !== link) return;
    const remotePeerId = link.to;
    const wasOpen = Boolean(link.peer?.hasOpened);
    peers.delete(remotePeerId);
    link.peer?.close();
    if (!detail?.fromRemoteClose) sendSignal(link, 'close');
    updateManagerRoomPeers();

    // Pure origin-side sender links simply clean up without receiver retry tracking.
    if (link.role === 'sender') {
      manager?.detachPeer(remotePeerId, { keepComplete: true, failed: false });
      notify();
      return;
    }

    const failure = {
      stage: String(detail?.stage || (wasOpen ? 'connected' : 'ice-checking')),
      code: String(detail?.code || (wasOpen ? 'connection-lost' : 'connect-failed')),
      reason: String(message || 'Direct connection failed.'),
      retryable: detail?.retryable !== undefined ? Boolean(detail.retryable) : wasOpen,
      at: Number.isFinite(detail?.at) ? detail.at : Date.now(),
    };

    const st = state();
    const peerStillInRoom = Boolean(st?.viewers?.some(v => v.peerId === remotePeerId));
    const neededShares = receiveConsent && peerStillInRoom ? acceptedIncompleteSharesForPeer(remotePeerId, st) : [];
    const activeShareIds = neededShares.map(s => s.id);
    const activeId = st?.media?.fileId;
    const statsBefore = activeId ? manager?.getFileStats(activeId) : null;

    if (!receiveConsent || !peerStillInRoom || activeShareIds.length === 0) {
      retryController.resetPeer(remotePeerId);
      lastFailuresByPeer.delete(remotePeerId);
      manager?.detachPeer(remotePeerId, {
        reason: failure.reason,
        code: failure.code,
        stage: failure.stage,
        keepComplete: true,
        failed: false,
      });
      notify();
      return;
    }

    const outcome = retryController.recordFailure(remotePeerId, {
      failure,
      activeShareIds,
      onRetryReady: peerId => {
        const cur = state();
        if (!cur || !receiveConsent) return;
        if (!cur.viewers?.some(v => v.peerId === peerId)) {
          retryController.resetPeer(peerId);
          return;
        }
        const live = peers.get(peerId);
        if (live && !live.peer.isClosed) return;
        const stillNeeded = acceptedIncompleteSharesForPeer(peerId, cur);
        if (!stillNeeded.length) {
          retryController.resetPeer(peerId);
          return;
        }
        const curActiveId = cur.media?.fileId || '';
        const preferred = stillNeeded.find(s => s.fileId === curActiveId) || stillNeeded[0];
        connectToPeer(peerId, preferred.id, viewerNameFor(peerId, cur), {
          isSwarm: Boolean(preferred.originKey),
        });
      },
    });

    if (!outcome.terminal) {
      manager?.detachPeer(remotePeerId, {
        reason: failure.reason,
        code: failure.code,
        stage: failure.stage,
        retryable: true,
        retrying: true,
        attempt: outcome.attempt,
        maxRetries: outcome.maxRetries,
        nextRetryAt: outcome.nextRetryAt,
        keepComplete: true,
        failed: false,
      });
      lastFailuresByPeer.set(remotePeerId, {
        peerLabel: link.viewerName || 'Viewer',
        role: link.role,
        iceMode: activeIceConfig().iceMode,
        status: 'reconnecting',
        retryAttempts: outcome.attempt,
        failure,
      });
      notify();
      return;
    }

    manager?.detachPeer(remotePeerId, {
      reason: failure.reason,
      code: failure.code,
      stage: failure.stage,
      retryable: false,
      keepComplete: true,
      failed: true,
    });
    lastFailuresByPeer.set(remotePeerId, {
      peerLabel: link.viewerName || 'Viewer',
      role: link.role,
      iceMode: activeIceConfig().iceMode,
      status: 'failed',
      retryAttempts: outcome.attempt,
      failure,
    });
    const statsAfter = activeId ? manager?.getFileStats(activeId) : null;
    if (
      activeId &&
      playingDirectFileId === activeId &&
      !statsBefore?.complete &&
      statsAfter?.status === 'failed' &&
      !player.getLocalFile()?.reader
    ) {
      playingDirectFileId = null;
      onLostDirect?.(failure.reason, { failed: true, failure });
    }
    notify();
  }

  function connectToPeer(remotePeerId, shareId, viewerName, { isSwarm = false } = {}) {
    if (!capable || !remotePeerId || !shareId) return null;
    const existing = peers.get(remotePeerId);
    if (existing && !existing.peer.isClosed) {
      existing.shareId = shareId;
      if (viewerName) existing.viewerName = viewerName;
      return existing;
    }
    const { iceServers, allowServerReflexive, iceMode } = activeIceConfig();
    const role = isSwarm ? 'peer' : 'receiver';
    const link = {
      to: remotePeerId,
      pair: crypto.randomUUID(),
      shareId,
      viewerName: viewerName || 'Viewer',
      isSwarm: Boolean(isSwarm),
      initiator: true,
      role,
      peer: null,
    };
    try {
      link.peer = createDirectPeer({
        ...(peerOptions || {}),
        role,
        initiator: true,
        uploadLimiter,
        iceServers,
        allowServerReflexive,
        peerLabel: link.viewerName,
        signal: sdp => sendSignal(link, 'offer', sdp),
        onControl: msg => manager?.handlePeerControl(remotePeerId, msg),
        onOpen: () => {
          if (peers.get(remotePeerId) !== link) return;
          retryController.recordOpen(remotePeerId);
          lastFailuresByPeer.delete(remotePeerId);
          manager?.attachPeer(remotePeerId, link.peer);
          updateManagerRoomPeers();
          tryStartActivePlayback();
          notify();
        },
        onFailure: (message, detail) => handlePeerFailure(link, message, detail),
        onActivity: notify,
      });
    } catch (err) {
      const failure = {
        stage: 'init',
        code: err?.code || 'unsupported',
        reason: err?.message || 'This browser cannot make a direct connection.',
        retryable: false,
        at: Date.now(),
      };
      retryController.recordFailure(remotePeerId, {
        failure,
        activeShareIds: acceptedIncompleteSharesForPeer(remotePeerId).map(s => s.id),
      });
      lastFailuresByPeer.set(remotePeerId, {
        peerLabel: link.viewerName,
        role,
        iceMode,
        status: 'failed',
        retryAttempts: 0,
        failure,
      });
      manager?.detachPeer(remotePeerId, {
        reason: failure.reason,
        code: failure.code,
        stage: failure.stage,
        retryable: false,
        keepComplete: true,
        failed: true,
      });
      notify();
      return null;
    }
    peers.set(remotePeerId, link);
    manager?.attachPeer(remotePeerId, link.peer);
    updateManagerRoomPeers();
    void link.peer.offer();
    heartbeat();
    notify();
    return link;
  }

  function tryStartActivePlayback() {
    const st = state();
    const fileId = st?.media?.fileId;
    if (!fileId || !manager) return false;
    // Viewer already has their own local File selected for playback -> never override it.
    if (player.getLocalFile() instanceof File) return false;
    if (player.getLocalFile()?.reader && playingDirectFileId === fileId) return true;
    const stats = manager.getFileStats(fileId);
    if (!stats || stats.isOrigin) return false;
    const originOpen = Boolean(stats.senderPeerId && peers.get(stats.senderPeerId)?.peer?.isOpen);
    const canPlay = stats.complete || originOpen || stats.connectedSourceCount > 0;
    if (!canPlay) return false;
    const reader = manager.getReader(fileId);
    if (!reader) return false;
    playingDirectFileId = fileId;
    manager.setActiveFile(fileId);
    onPlayDirect?.(reader, stats);
    return true;
  }

  async function sendStopShare(shareId, { reportError = false } = {}) {
    if (!shareId || pendingStopShareIds.has(shareId)) return;
    pendingStopShareIds.add(shareId);
    try {
      await client()?.requestCommand('file.stop', { shareId });
      stopRetryCounts.delete(shareId);
    } catch (err) {
      if (reportError) status?.(err?.message || 'Could not stop sharing.');
    } finally {
      pendingStopShareIds.delete(shareId);
    }
  }

  async function prepareOriginSigner() {
    if (!globalThis.crypto?.subtle) return null;
    try {
      return await createOriginSigner();
    } catch {
      return null;
    }
  }

  async function registerConsentedFile(fileId, file, { shareId = '', signer = null, shareNow = false } = {}) {
    if (!fileId || !(file instanceof File)) return;
    explicitlyStopped.delete(fileId);
    const st = state();
    const currentRoom = getRoomId?.() || roomId || st?.roomId || '';
    const contentTag = await fileContentTag(file, currentRoom).catch(() => '');
    if (explicitlyStopped.has(fileId)) {
      if (shareId) void sendStopShare(shareId);
      return;
    }
    const serverShare = shareForFile(st, fileId);
    const resolvedSigner = signer || (serverShare?.originKey ? null : await prepareOriginSigner());
    const entry = {
      fileId,
      shareId: shareId || '',
      file,
      size: file.size,
      contentTag,
      signer: resolvedSigner,
      active: Boolean(shareId),
      pending: false,
    };
    senderShares.set(fileId, entry);
    if (entry.active) {
      const mgr = ensureManager(currentRoom);
      if (mgr && entry.signer) {
        mgr.registerOriginShare({
          fileId,
          shareId: entry.shareId,
          file: entry.file,
          signer: entry.signer,
          originPeerId: st?.you?.peerId || '',
          originName: viewerNameFor(st?.you?.peerId, st),
          contentTag: entry.contentTag,
        });
      }
      syncLegacySenderPeers();
      heartbeat();
    } else if (shareNow) {
      await shareFile(fileId, file);
    }
    notify();
  }

  async function shareFile(fileId, file) {
    const st = state();
    if (!st || !capable || !fileId || !(file instanceof File)) return false;
    if (!st.you?.canChooseMedia) {
      status?.('Media permission required to share files.');
      return false;
    }
    const existing = shareForFile(st, fileId);
    if (existing && existing.source && existing.source !== st.you.peerId) {
      status?.('Someone else is already sharing this file.');
      return false;
    }
    explicitlyStopped.delete(fileId);
    if (existing?.id) stopRetryCounts.delete(existing.id);
    const currentRoom = getRoomId?.() || roomId || st.roomId || '';
    const prevEntry = senderShares.get(fileId);
    // Reuse signer when reclaiming the same local File after an unexpected drop so
    // remaining peers keep 100% of their cached verified pieces!
    const signer =
      prevEntry && prevEntry.file === file && prevEntry.signer ? prevEntry.signer : await prepareOriginSigner();
    const contentTag = await fileContentTag(file, currentRoom).catch(() => '');
    if (explicitlyStopped.has(fileId)) return false;

    const alreadyMine = Boolean(existing && existing.source === st.you.peerId);
    const entry = {
      fileId,
      shareId: alreadyMine ? existing.id : '',
      file,
      size: file.size,
      contentTag,
      signer,
      active: alreadyMine,
      pending: !alreadyMine,
    };
    senderShares.set(fileId, entry);
    if (!alreadyMine) {
      try {
        const res = await client().requestCommand('file.share', {
          fileId,
          size: file.size,
          ...(signer?.originKey ? { originKey: signer.originKey } : {}),
        });
        const createdShareId = res?.shareId || state()?.directShares?.find(s => s.fileId === fileId)?.id || '';
        if (explicitlyStopped.has(fileId) || senderShares.get(fileId) !== entry) {
          if (createdShareId) void sendStopShare(createdShareId);
          return false;
        }
        entry.shareId = createdShareId;
        entry.active = Boolean(entry.shareId);
        entry.pending = false;
      } catch (err) {
        if (senderShares.get(fileId) === entry) {
          entry.pending = false;
          entry.active = false;
        }
        status?.(err?.message || 'Could not share file.');
        notify();
        return false;
      }
    }
    const mgr = ensureManager(currentRoom);
    if (mgr && entry.active && entry.signer) {
      mgr.registerOriginShare({
        fileId,
        shareId: entry.shareId,
        file: entry.file,
        signer: entry.signer,
        originPeerId: state()?.you?.peerId || '',
        originName: viewerNameFor(state()?.you?.peerId),
        contentTag: entry.contentTag,
      });
    }
    syncLegacySenderPeers();
    heartbeat();
    notify();
    return true;
  }

  async function stopSharingFile(fileId) {
    const st = state();
    const entry = senderShares.get(fileId);
    const serverShare = shareForFile(st, fileId);
    const canStopServer =
      serverShare && (serverShare.source === st?.you?.peerId || st?.you?.isCreator || Boolean(entry?.shareId));
    const shareIdToStop = (canStopServer ? serverShare.id : '') || entry?.shareId || '';
    explicitlyStopped.add(fileId);
    if (entry) {
      entry.active = false;
      entry.pending = false;
      entry.shareId = '';
    }
    manager?.unregisterOriginShare(fileId);
    syncLegacySenderPeers();
    notify();
    if (shareIdToStop) {
      await sendStopShare(shareIdToStop, { reportError: true });
    }
    notify();
  }

  function setContributeConsent(enabled) {
    const next = Boolean(enabled);
    if (next === contributeConsent) return;
    contributeConsent = next;
    manager?.setContributeEnabled(contributeConsent);
    syncContributeCommand();
    const st = state();
    if (st) {
      updateManagerRoomPeers(st);
      if (contributeConsent && receiveConsent) {
        syncSharesFromState(st);
      }
    }
    notify();
  }

  function setUploadLimitBps(bps) {
    const clean = Math.max(0, Math.floor(Number(bps) || 0));
    uploadLimitBps = clean;
    saveUploadLimitPref(clean);
    uploadLimiter.setLimit(clean);
    notify();
  }

  function setReceiveConsent(enabled, { connectNow = true, contribute } = {}) {
    receiveConsent = Boolean(enabled);
    declinedReceiveFiles.clear();
    if (contribute !== undefined) {
      contributeConsent = Boolean(contribute && receiveConsent);
      manager?.setContributeEnabled(contributeConsent);
      syncContributeCommand();
    }
    if (!receiveConsent) {
      if (contributeConsent) {
        contributeConsent = false;
        manager?.setContributeEnabled(false);
        syncContributeCommand();
      }
      retryController.clearAll();
      lastFailuresByPeer.clear();
      const st = state();
      const myPeerId = st?.you?.peerId;
      const keepOriginLinks = isOriginOfAnyActiveShare(myPeerId, allSharesFromState(st));
      for (const link of [...peers.values()]) {
        if (keepOriginLinks && link.role === 'sender') continue;
        closePeerLink(link, { notifyRemote: true, reason: '', keepComplete: false });
      }
      if (playingDirectFileId && player.getLocalFile()?.reader) {
        playingDirectFileId = null;
        onLostDirect?.('', { optOut: true });
      }
      void manager?.clearAll();
      notify();
      return;
    }
    const st = state();
    if (connectNow && st) {
      syncSharesFromState(st);
    }
    notify();
  }

  function dropReceivedFile(fileId) {
    const targetId = fileId || state()?.media?.fileId;
    if (!targetId) return Promise.resolve();
    declinedReceiveFiles.add(targetId);
    const stats = manager?.getFileStats(targetId);
    if (playingDirectFileId === targetId && player.getLocalFile()?.reader) {
      playingDirectFileId = null;
      onLostDirect?.('', { disconnected: true });
    }
    // Clear cache and notify swarm peers (`bf: empty, up: false`) before removing.
    const removePromise = manager ? manager.removeFile(targetId) : Promise.resolve();
    if (stats?.senderPeerId) {
      const link = peers.get(stats.senderPeerId);
      const otherNeeded = [...(manager?.getAllStats()?.values() || [])].some(
        s => !s.isOrigin && s.fileId !== targetId && !s.complete && s.shareId,
      );
      if (link && !otherNeeded && !contributeConsent) {
        closePeerLink(link, { notifyRemote: true, keepComplete: true });
      }
      if (!otherNeeded) {
        retryController.resetPeer(stats.senderPeerId);
        lastFailuresByPeer.delete(stats.senderPeerId);
      }
    }
    notify();
    return removePromise;
  }

  function disconnectFile(fileId) {
    void dropReceivedFile(fileId);
  }

  function retryFile(fileId) {
    const st = state();
    const targetId = fileId || st?.media?.fileId;
    if (!st || !targetId) return;
    const share = shareForFile(st, targetId);
    if (!share || share.source === st.you?.peerId) return;
    declinedReceiveFiles.delete(targetId);
    receiveConsent = true;
    ensureManager(getRoomId?.() || st.roomId);

    const targets = [];
    if (share.source) targets.push(share.source);
    if (share.originKey) {
      for (const v of st.viewers || []) {
        if (v.peerId && v.peerId !== st.you?.peerId && v.contributing && !targets.includes(v.peerId)) {
          targets.push(v.peerId);
        }
      }
    }
    for (const peerId of targets) {
      retryController.resetPeer(peerId);
      lastFailuresByPeer.delete(peerId);
      const prev = peers.get(peerId);
      if (prev && prev.peer.isClosed) {
        closePeerLink(prev, { notifyRemote: false, keepComplete: true });
      } else if (prev && peerId === share.source) {
        closePeerLink(prev, { notifyRemote: true, keepComplete: true });
      }
    }

    for (const s of allSharesFromState(st)) {
      if (s.source === st.you?.peerId) continue;
      if (s.fileId !== share.fileId && (declinedReceiveFiles.has(s.fileId) || getLocalCopy?.(s.fileId)?.file instanceof File)) {
        continue;
      }
      if (s.fileId === share.fileId || (share.source && s.source === share.source)) {
        manager?.registerShare({
          fileId: s.fileId,
          shareId: s.id,
          originPeerId: s.source || '',
          originName: s.sourceName,
          originKey: s.originKey || '',
          originOnline: s.originOnline !== undefined ? s.originOnline : Boolean(s.source),
          size: s.size || 0,
          resetFailure: true,
        });
      }
    }
    if (st.media?.fileId === targetId) manager?.setActiveFile(targetId);
    if (share.source) {
      connectToPeer(share.source, share.id, share.sourceName, { isSwarm: Boolean(share.originKey) });
    }
    syncSharesFromState(st);
    notify();
  }

  function watchFromSender(fileId, { contribute } = {}) {
    const st = state();
    const targetId = fileId || st?.media?.fileId;
    if (!st || !targetId) return;
    player.unlockAudio?.();
    declinedReceiveFiles.delete(targetId);
    receiveConsent = true;
    if (contribute !== undefined) {
      contributeConsent = Boolean(contribute);
      manager?.setContributeEnabled(contributeConsent);
      syncContributeCommand(st);
    }
    const share = shareForFile(st, targetId);
    if (share && share.source !== st.you?.peerId) {
      if (share.source) {
        retryController.resetPeer(share.source);
        lastFailuresByPeer.delete(share.source);
      }
      ensureManager(getRoomId?.() || st.roomId);
      manager?.registerShare({
        fileId: share.fileId,
        shareId: share.id,
        originPeerId: share.source || '',
        originName: share.sourceName,
        originKey: share.originKey || '',
        originOnline: share.originOnline !== undefined ? share.originOnline : Boolean(share.source),
        size: share.size || 0,
        resetFailure: true,
      });
    }
    syncSharesFromState(st);
    if (share && share.source && share.source !== st.you?.peerId) {
      if (!tryStartActivePlayback()) {
        connectToPeer(share.source, share.id, share.sourceName, { isSwarm: Boolean(share.originKey) });
      }
    }
    notify();
  }

  function selectBoundedSwarmNeighbors(myPeerId, contributorPeerIds) {
    const others = contributorPeerIds.filter(id => id && id !== myPeerId);
    if (others.length <= MAX_SWARM_PEERS) return others;
    const all = [...new Set([...others, myPeerId])].sort();
    const n = all.length;
    const myIdx = all.indexOf(myPeerId);
    if (myIdx < 0) return others.slice(0, MAX_SWARM_PEERS);
    const offsets = [1, 2, n - 1, n - 2, Math.floor(n / 2)];
    const picked = [];
    for (const off of offsets) {
      const candidate = all[(myIdx + off) % n];
      if (candidate !== myPeerId && !picked.includes(candidate)) picked.push(candidate);
      if (picked.length >= MAX_SWARM_PEERS) break;
    }
    return picked;
  }

  function syncSharesFromState(st, { allowAutoPlay = true } = {}) {
    if (!st || !capable) return;
    const mgr = ensureManager(getRoomId?.() || st.roomId);
    const shares = allSharesFromState(st);
    const nextShareMap = new Map(shares.map(s => [s.fileId, s]));
    const myPeerId = st.you?.peerId || '';

    syncContributeCommand(st);
    updateManagerRoomPeers(st);

    // 1. Reconcile original shares owned by us
    for (const [fId, entry] of senderShares.entries()) {
      const serverShare = nextShareMap.get(fId);
      if (explicitlyStopped.has(fId)) {
        entry.active = false;
        entry.pending = false;
        entry.shareId = '';
        mgr?.unregisterOriginShare(fId);
        if (serverShare && serverShare.source === myPeerId && !pendingStopShareIds.has(serverShare.id)) {
          const attempts = stopRetryCounts.get(serverShare.id) || 0;
          if (attempts < 3) {
            stopRetryCounts.set(serverShare.id, attempts + 1);
            void sendStopShare(serverShare.id);
          }
        }
        continue;
      }
      if (serverShare && serverShare.source === myPeerId) {
        entry.shareId = serverShare.id;
        entry.active = true;
        entry.pending = false;
        if (mgr && entry.signer) {
          mgr.registerOriginShare({
            fileId: fId,
            shareId: entry.shareId,
            file: entry.file,
            signer: entry.signer,
            originPeerId: myPeerId,
            originName: viewerNameFor(myPeerId, st),
            contentTag: entry.contentTag,
          });
        }
      } else if (!entry.pending) {
        entry.active = false;
        entry.shareId = '';
        mgr?.unregisterOriginShare(fId);
        // Re-share consented file automatically on history replay (when not explicitly stopped).
        if (
          st.media?.fileId === fId &&
          !serverShare &&
          !explicitlyStopped.has(fId) &&
          st.you?.canChooseMedia &&
          getLocalCopy?.(fId)?.file === entry.file
        ) {
          void shareFile(fId, entry.file);
        }
      }
    }
    for (const fId of explicitlyStopped) {
      if (senderShares.has(fId)) continue;
      const serverShare = nextShareMap.get(fId);
      if (serverShare && serverShare.source === myPeerId && !pendingStopShareIds.has(serverShare.id)) {
        const attempts = stopRetryCounts.get(serverShare.id) || 0;
        if (attempts < 3) {
          stopRetryCounts.set(serverShare.id, attempts + 1);
          void sendStopShare(serverShare.id);
        }
      }
    }
    syncLegacySenderPeers();

    // Prune peer connections and retry records for viewers who left the room.
    const livePeerIds = new Set((st.viewers || []).map(v => v.peerId).filter(Boolean));
    retryController.prunePeers(livePeerIds);
    for (const peerId of [...lastFailuresByPeer.keys()]) {
      if (!livePeerIds.has(peerId)) lastFailuresByPeer.delete(peerId);
    }
    for (const link of [...peers.values()]) {
      if (!livePeerIds.has(link.to)) {
        closePeerLink(link, {
          notifyRemote: false,
          keepComplete: true,
          reason: `${link.viewerName || 'Peer'} disconnected.`,
        });
      }
    }

    // 2. Detect unexpected origin drops on legacy shares or originOnline transitions on swarm shares
    for (const [prevFileId, prevShare] of lastShareMap.entries()) {
      if (prevShare.source === myPeerId) continue;
      const nextShare = nextShareMap.get(prevFileId);
      if (!nextShare && prevShare.source) {
        const senderStillSharingAnything = shares.some(s => s.source === prevShare.source);
        if (!senderStillSharingAnything) {
          retryController.resetPeer(prevShare.source);
          lastFailuresByPeer.delete(prevShare.source);
          const link = peers.get(prevShare.source);
          if (link) {
            closePeerLink(link, {
              notifyRemote: false,
              keepComplete: true,
              reason: `${prevShare.sourceName || 'Sender'} disconnected.`,
            });
          } else {
            mgr?.detachPeer(prevShare.source, {
              keepComplete: true,
              reason: `${prevShare.sourceName || 'Sender'} disconnected.`,
            });
          }
        }
      } else if (nextShare && prevShare.source && !nextShare.source) {
        // Verified swarm share survived origin disconnect! Detach ONLY the departed origin peer
        // and leave all contributing peer connections open so swarm recovery completes cleanly.
        retryController.resetPeer(prevShare.source);
        lastFailuresByPeer.delete(prevShare.source);
        const link = peers.get(prevShare.source);
        if (link) {
          closePeerLink(link, { notifyRemote: false, keepComplete: true });
        } else {
          mgr?.detachPeer(prevShare.source, { keepComplete: true });
        }
      }
    }
    lastShareMap = nextShareMap;

    // 3. Reconcile incoming shares & peer topology when viewer opted into receiving
    const activeFileId = st.media?.fileId || null;
    mgr?.setActiveFile(activeFileId);

    if (receiveConsent) {
      const originTargets = new Map(); // originPeerId -> { shareId, senderName, activeShareIds, isSwarm }
      const swarmShares = [];

      for (const share of shares) {
        if (share.source && share.source === myPeerId) continue;
        if (declinedReceiveFiles.has(share.fileId)) continue;
        if (getLocalCopy?.(share.fileId)?.file instanceof File) continue;

        mgr?.registerShare({
          fileId: share.fileId,
          shareId: share.id,
          originPeerId: share.source || '',
          originName: share.sourceName,
          originKey: share.originKey || '',
          originOnline: share.originOnline !== undefined ? share.originOnline : Boolean(share.source),
          size: share.size || 0,
        });
        const stats = mgr?.getFileStats(share.fileId);
        if (share.originKey) {
          swarmShares.push({ share, complete: Boolean(stats?.complete) });
        }
        if (!stats?.complete && share.source) {
          const existingInfo = originTargets.get(share.source);
          if (!existingInfo) {
            originTargets.set(share.source, {
              shareId: share.id,
              senderName: share.sourceName,
              activeShareIds: [share.id],
              isSwarm: Boolean(share.originKey),
            });
          } else {
            existingInfo.activeShareIds.push(share.id);
            if (share.originKey) existingInfo.isSwarm = true;
            if (share.fileId === activeFileId) {
              existingInfo.shareId = share.id;
              existingInfo.senderName = share.sourceName;
            }
          }
        }
      }

      // 3a. Connect to live original senders for incomplete shares (receiver always initiates to origin).
      for (const [originPeerId, info] of originTargets) {
        const existing = peers.get(originPeerId);
        if (!existing || existing.peer.isClosed) {
          const decision = retryController.canAutoConnect(originPeerId, info.activeShareIds);
          if (decision.allowed) {
            if (decision.reason === 'new-session') {
              lastFailuresByPeer.delete(originPeerId);
              for (const s of shares) {
                if (s.source !== originPeerId || declinedReceiveFiles.has(s.fileId)) continue;
                if (getLocalCopy?.(s.fileId)?.file instanceof File) continue;
                mgr?.registerShare({
                  fileId: s.fileId,
                  shareId: s.id,
                  originPeerId: s.source,
                  originName: s.sourceName,
                  originKey: s.originKey || '',
                  originOnline: true,
                  size: s.size || 0,
                  resetFailure: true,
                });
              }
            }
            connectToPeer(originPeerId, info.shareId, info.senderName, { isSwarm: info.isSwarm });
          } else if (decision.state === 'failed') {
            const anyNotMarkedFailed = [...(mgr?.getAllStats()?.values() || [])].some(
              s => !s.isOrigin && s.senderPeerId === originPeerId && !s.complete && s.status !== 'failed' && s.connectedSourceCount === 0,
            );
            if (anyNotMarkedFailed) {
              mgr?.detachPeer(originPeerId, {
                reason: decision.failure?.reason || 'Direct connection failed.',
                code: decision.failure?.code || 'connect-failed',
                stage: decision.failure?.stage || 'ice-checking',
                retryable: false,
                keepComplete: true,
                failed: true,
              });
            }
          }
        } else {
          existing.shareId = info.shareId;
        }
      }

      // 3b. Connect to bounded room swarm contributors (deterministic glare-free initiation).
      if (swarmShares.length > 0) {
        const activeSwarmShare =
          swarmShares.find(x => x.share.fileId === activeFileId)?.share || swarmShares[0].share;
        const swarmShareIds = swarmShares.map(x => x.share.id);
        const anySwarmIncomplete = swarmShares.some(x => !x.complete);
        const originPeerIds = new Set(swarmShares.map(x => x.share.source).filter(Boolean));
        const roomContributors = (st.viewers || [])
          .filter(v => v.peerId && v.peerId !== myPeerId && v.contributing && !originPeerIds.has(v.peerId))
          .map(v => v.peerId);
        const neighbors = selectBoundedSwarmNeighbors(myPeerId, roomContributors);

        for (const neighborPeerId of neighbors) {
          if (peers.has(neighborPeerId)) continue;
          if (peers.size >= MAX_SWARM_PEERS + originPeerIds.size) break;
          // Glare-free rule:
          // - Contributor <-> Contributor: lexicographically smaller peerId initiates.
          // - Receive-only -> Contributor: receive-only initiates (only if we still need pieces).
          const shouldInitiate = contributeConsent
            ? myPeerId < neighborPeerId
            : anySwarmIncomplete;
          if (!shouldInitiate) continue;
          const decision = retryController.canAutoConnect(neighborPeerId, swarmShareIds);
          if (!decision.allowed) continue;
          connectToPeer(neighborPeerId, activeSwarmShare.id, viewerNameFor(neighborPeerId, st), { isSwarm: true });
        }
      }

      if (allowAutoPlay) tryStartActivePlayback();
    }

    // 4. Close idle peer links that have no remaining authorized purpose.
    const anyLiveOriginShares = isOriginOfAnyActiveShare(myPeerId, shares);
    const anySwarmShares = shares.some(s => Boolean(s.originKey));
    for (const [remotePeerId, link] of [...peers.entries()]) {
      if (link.role === 'sender') continue; // managed by syncLegacySenderPeers
      const isOriginPeer = shares.some(s => s.source === remotePeerId);
      const remoteContributor = Boolean(st.viewers?.some(v => v.peerId === remotePeerId && v.contributing));
      const stillNeedsFromPeer =
        receiveConsent &&
        (isOriginPeer || (anySwarmShares && remoteContributor)) &&
        [...(mgr?.getAllStats()?.values() || [])].some(s => !s.isOrigin && !s.complete && s.shareId);
      const stillServingSwarm =
        anySwarmShares &&
        ((contributeConsent && receiveConsent) || anyLiveOriginShares);
      if (!stillNeedsFromPeer && !stillServingSwarm) {
        closePeerLink(link, { notifyRemote: false, keepComplete: true });
      }
    }

    updateManagerRoomPeers(st);
    heartbeat();
    notify();
  }

  function update(st) {
    if (!st) return;
    const versionChanged = st.mediaVersion !== lastStateMediaVersion;
    lastStateMediaVersion = st.mediaVersion;
    syncSharesFromState(st, { allowAutoPlay: !versionChanged });
  }

  function onMediaReset() {
    playingDirectFileId = null;
  }

  function syncQueue(st, upcomingItems = [], historyItems = []) {
    if (!st || !manager) return;
    const upcomingFileIds = upcomingItems
      .map(item => item?.fileId)
      .filter(id => Boolean(id) && !(getLocalCopy?.(id)?.file instanceof File));
    manager.setQueueOrder(upcomingFileIds);

    const keep = new Set();
    if (st.media?.fileId) keep.add(st.media.fileId);
    if (st.ending?.completed?.fileId) keep.add(st.ending.completed.fileId);
    for (const item of upcomingItems) if (item?.fileId) keep.add(item.fileId);
    for (const item of historyItems) if (item?.fileId) keep.add(item.fileId);
    void manager.pruneFiles(keep);

    for (const fId of [...senderShares.keys()]) {
      if (!keep.has(fId)) {
        senderShares.delete(fId);
        explicitlyStopped.delete(fId);
      }
    }
    for (const fId of [...declinedReceiveFiles]) {
      if (!keep.has(fId)) {
        declinedReceiveFiles.delete(fId);
      }
    }
    syncLegacySenderPeers();
    notify();
  }

  function receive(msg) {
    const st = state();
    if (!st) return;
    if (msg.type === 'file.revoked') {
      const revokedFileId = msg.fileId;
      const revokedShareId = msg.shareId;
      const revokedStats = manager?.getFileStats(revokedFileId);
      lastShareMap.delete(revokedFileId);
      if (manager?.hasFile(revokedFileId)) {
        void manager.revokeShare(revokedFileId, revokedShareId);
      }
      if (revokedStats?.senderPeerId) {
        const remainingForSender = allSharesFromState(st).filter(
          s =>
            s.source === revokedStats.senderPeerId &&
            s.fileId !== revokedFileId &&
            s.id !== revokedShareId &&
            !declinedReceiveFiles.has(s.fileId),
        );
        if (remainingForSender.length === 0) {
          retryController.resetPeer(revokedStats.senderPeerId);
          lastFailuresByPeer.delete(revokedStats.senderPeerId);
        }
      }
      if (playingDirectFileId === revokedFileId && player.getLocalFile()?.reader) {
        playingDirectFileId = null;
        onLostDirect?.('Sharing stopped.', { revoked: true });
      }
      notify();
      return;
    }

    if (msg.type !== 'file.signal') return;
    const shares = allSharesFromState(st);
    const share = shares.find(s => s.id === msg.shareId);
    const remoteViewer = st.viewers?.find(v => v.peerId === msg.from);
    if (!share || !remoteViewer) return;
    const myPeerId = st.you?.peerId || '';
    const isOrigin = Boolean(share.source && share.source === myPeerId);
    const isSwarm = Boolean(share.originKey);

    if (msg.kind === 'offer') {
      // Check authorization to accept this offer.
      const legacyShareMap = currentLegacySenderSharesMap();
      const canServeAsOrigin = isOrigin && (isSwarm ? Boolean(senderShares.get(share.fileId)?.active) : legacyShareMap.has(msg.shareId));
      const canParticipateInSwarm =
        isSwarm &&
        (contributeConsent || (receiveConsent && Boolean(remoteViewer.contributing)));
      if (!canServeAsOrigin && !canParticipateInSwarm) {
        sendSignal({ to: msg.from, pair: msg.pair, shareId: msg.shareId }, 'close');
        return;
      }

      const existing = peers.get(msg.from);
      if (existing && !existing.peer.isClosed) {
        if (existing.peer.isOpen) {
          // Already have a live multiplexed connection to this peer -> ignore duplicate offer.
          return;
        }
        if (existing.initiator && myPeerId < msg.from) {
          // Glare tie-breaker: smaller peerId keeps its outgoing offer.
          return;
        }
        closePeerLink(existing, { notifyRemote: false, keepComplete: true });
      }

      const maxAllowed = isOrigin ? MAX_ORIGIN_PEERS + MAX_SWARM_PEERS : MAX_SWARM_PEERS + 2;
      if (peers.size >= maxAllowed) {
        sendSignal({ to: msg.from, pair: msg.pair, shareId: msg.shareId }, 'close');
        return;
      }

      const mgr = ensureManager(getRoomId?.() || st.roomId);
      const role = isSwarm ? 'peer' : 'sender';
      const link = {
        to: msg.from,
        pair: msg.pair,
        shareId: msg.shareId,
        viewerName: remoteViewer.name || 'Viewer',
        isSwarm,
        initiator: false,
        role,
        peer: null,
      };
      const { iceServers, allowServerReflexive } = activeIceConfig();
      try {
        link.peer = createDirectPeer({
          ...(peerOptions || {}),
          role,
          initiator: false,
          shares: isSwarm ? undefined : legacyShareMap,
          uploadLimiter,
          iceServers,
          allowServerReflexive,
          peerLabel: link.viewerName,
          signal: sdp => sendSignal(link, 'answer', sdp),
          onControl: ctrl => manager?.handlePeerControl(msg.from, ctrl),
          onOpen: () => {
            if (peers.get(msg.from) !== link) return;
            retryController.recordOpen(msg.from);
            lastFailuresByPeer.delete(msg.from);
            if (isSwarm) {
              mgr?.attachPeer(msg.from, link.peer);
              updateManagerRoomPeers();
              tryStartActivePlayback();
            }
            notify();
          },
          onFailure: (message, detail) => {
            if (role === 'sender') closePeerLink(link, { notifyRemote: true });
            else handlePeerFailure(link, message, detail);
          },
          onActivity: notify,
        });
      } catch {
        sendSignal(link, 'close');
        return;
      }
      peers.set(link.to, link);
      if (isSwarm) {
        mgr?.attachPeer(link.to, link.peer);
        updateManagerRoomPeers();
      }
      void link.peer.accept(msg.sdp);
      heartbeat();
      notify();
      return;
    }

    const link = peers.get(msg.from);
    if (!link || link.pair !== msg.pair || link.to !== msg.from) return;
    if (msg.kind === 'answer' && link.initiator) {
      void link.peer?.accept(msg.sdp);
    } else if (msg.kind === 'close') {
      if (link.role === 'sender') closePeerLink(link, { notifyRemote: false });
      else {
        const wasOpen = Boolean(link.peer?.hasOpened);
        handlePeerFailure(link, wasOpen ? 'Direct connection closed.' : 'Peer declined or is busy.', {
          code: wasOpen ? 'remote-closed' : 'rejected-by-peer',
          stage: wasOpen ? 'connected' : 'signaling',
          retryable: wasOpen,
          fromRemoteClose: true,
        });
      }
    }
  }

  function heartbeat() {
    clearTimeout(leaseTimer);
    if (peers.size > 0 || [...senderShares.values()].some(s => s.active)) {
      leaseTimer = setTimeout(() => {
        for (const link of [...peers.values()]) {
          closePeerLink(link, { notifyRemote: false, keepComplete: true, reason: 'Room connection lost.' });
        }
        notify();
      }, HEARTBEAT_LEASE_MS);
    }
  }

  function beforeCopy(fileId, file) {
    // Switching to a viewer's own local copy for `fileId`:
    // Never turn an independently selected local copy into a swarm source without explicit consent.
    const existingSent = senderShares.get(fileId);
    if (existingSent && existingSent.file !== file) {
      void stopSharingFile(fileId);
    }
    if (playingDirectFileId === fileId) {
      playingDirectFileId = null;
    }
    if (manager?.hasFile(fileId)) {
      const stats = manager.getFileStats(fileId);
      if (stats && !stats.isOrigin) {
        void manager.removeFile(fileId);
      }
    }
    notify();
  }

  function resume() {
    const st = state();
    const fileId = st?.media?.fileId;
    if (!fileId) return false;
    if (player.getLocalFile() instanceof File) return false;
    if (!manager?.hasFile(fileId)) return false;
    const stats = manager.getFileStats(fileId);
    if (!stats || stats.isOrigin) return false;
    const originOpen = Boolean(stats.senderPeerId && peers.get(stats.senderPeerId)?.peer?.isOpen);
    if (stats.complete || originOpen || stats.connectedSourceCount > 0) {
      const reader = manager.getReader(fileId);
      if (reader) {
        playingDirectFileId = fileId;
        manager.setActiveFile(fileId);
        onPlayDirect?.(reader, stats);
        return true;
      }
    }
    return false;
  }

  function setBufferedAhead(seconds) {
    manager?.setActiveBufferedAhead(seconds);
  }

  function setPreloadEnabled(enabled) {
    preloadEnabled = Boolean(enabled);
    savePreloadPref(preloadEnabled);
    manager?.setPreloadEnabled(preloadEnabled);
    notify();
  }

  async function clearFileCache(fileId) {
    if (!fileId) return;
    await dropReceivedFile(fileId);
  }

  function stop(reason = '', notifyRemote = false, { clearCache = false } = {}) {
    clearTimeout(leaseTimer);
    leaseTimer = null;
    retryController.clearAll();
    for (const link of [...peers.values()]) {
      closePeerLink(link, { notifyRemote, keepComplete: !clearCache, reason });
    }
    if (clearCache) {
      senderShares.clear();
      explicitlyStopped.clear();
      pendingStopShareIds.clear();
      stopRetryCounts.clear();
      declinedReceiveFiles.clear();
      lastFailuresByPeer.clear();
      lastShareMap.clear();
      receiveConsent = false;
      contributeConsent = false;
      syncedContributePeerId = '';
      syncedContributeValue = null;
      playingDirectFileId = null;
      if (manager) {
        void manager.close();
        manager = null;
        cache = null;
      }
      roomId = '';
    }
    notify();
  }

  function onConnectionLost() {
    clearTimeout(leaseTimer);
    leaseTimer = null;
    retryController.clearAll();
    syncedContributePeerId = '';
    syncedContributeValue = null;
    for (const link of [...peers.values()]) {
      closePeerLink(link, { notifyRemote: false, keepComplete: true, reason: 'Room connection lost.' });
    }
    for (const entry of senderShares.values()) {
      entry.active = false;
      entry.shareId = '';
      manager?.unregisterOriginShare(entry.fileId);
    }
    notify();
  }

  async function getDiagnostics() {
    const { iceMode, iceServers } = activeIceConfig();
    const peerReports = [];
    let idx = 1;
    for (const [peerId, link] of peers.entries()) {
      const retryInfo = retryController.getPeerState(peerId);
      const label = link.viewerName || `Viewer ${idx}`;
      idx++;
      if (link.peer?.getDiagnostics) {
        peerReports.push(
          await link.peer.getDiagnostics({
            peerLabel: label,
            retryAttempts: retryInfo?.attempts || 0,
          }),
        );
      }
    }
    for (const [peerId, rec] of lastFailuresByPeer.entries()) {
      if (peers.has(peerId)) continue;
      peerReports.push(
        await collectDirectPeerDiagnostics(null, {
          peerLabel: rec.peerLabel || `Viewer ${idx++}`,
          role: rec.role || 'peer',
          iceMode: rec.iceMode || iceMode,
          status: rec.status || 'failed',
          retryAttempts: rec.retryAttempts || 0,
          failure: rec.failure || null,
        }),
      );
    }
    const baseReport = buildDirectDiagnosticsReport({
      iceMode,
      stunConfigured: iceServers.length > 0,
      peers: peerReports,
      cache: cache?.getStats?.() || null,
    });
    const st = state();
    const activeStats = st?.media?.fileId ? manager?.getFileStats(st.media.fileId) : null;
    return {
      ...baseReport,
      swarm: {
        contributing: contributeConsent,
        uploadLimitBps,
        activeFile: activeStats
          ? {
              status: activeStats.status,
              complete: activeStats.complete,
              cachedBytes: activeStats.cachedBytes,
              totalBytes: activeStats.totalBytes,
              originBytesReceived: activeStats.originBytesReceived || 0,
              peerBytesReceived: activeStats.peerBytesReceived || 0,
              bytesUploaded: activeStats.bytesUploaded || 0,
              duplicateBytes: activeStats.duplicateBytes || 0,
              verifiedPieces: activeStats.verifiedPieces || 0,
              corruptPiecesRejected: activeStats.corruptPiecesRejected || 0,
              activeSourceCount: activeStats.activeSourceCount || 0,
              connectedSourceCount: activeStats.connectedSourceCount || 0,
              contributingPeerCount: activeStats.contributingPeerCount || 0,
              collectivelyComplete: Boolean(activeStats.collectivelyComplete),
              missingPieceCount: activeStats.missingPieceCount || 0,
            }
          : null,
      },
    };
  }

  function getFileTransferInfo(fileId) {
    const st = state();
    if (!st || !fileId) return null;
    const myPeerId = st.you?.peerId;
    const serverShare = shareForFile(st, fileId);
    const localSent = senderShares.get(fileId);

    // 1. Are we the original sender of this file?
    if (
      !explicitlyStopped.has(fileId) &&
      ((serverShare && serverShare.source === myPeerId) || (localSent?.active && localSent.shareId))
    ) {
      const shareId = serverShare?.id || localSent?.shareId || '';
      let uploadBps = 0;
      let bytesUploaded = 0;
      let activeViewers = 0;
      for (const link of peers.values()) {
        if (!link.peer?.isOpen) continue;
        activeViewers++;
        const sStats = link.peer.getStats();
        uploadBps += sStats.shareRates.get(shareId)?.uploadBps || 0;
        bytesUploaded += sStats.bytesSent || 0;
      }
      const originStats = manager?.getFileStats(fileId);
      return {
        role: 'sender',
        fileId,
        shareId,
        size: serverShare?.size || localSent?.size || 0,
        connectedViewers: activeViewers,
        uploadBps,
        bytesUploaded,
        hashedPages: originStats?.hashedPages || 0,
        totalHashPages: originStats?.totalHashPages || 0,
        swarmEnabled: Boolean(serverShare?.originKey || localSent?.signer),
        status: 'sharing',
      };
    }

    // 2. Do we have a receiver/contributor transfer or cache entry for this file?
    const rxStats = manager?.getFileStats(fileId);
    if (rxStats && !rxStats.isOrigin) {
      return {
        role: 'receiver',
        ...rxStats,
        senderName: rxStats.senderName || serverShare?.sourceName || 'Sender',
        contributing: contributeConsent,
        shareAvailable: Boolean(serverShare && serverShare.source !== myPeerId),
      };
    }

    // 3. Is someone else offering this file (before receiver opted in)?
    if (serverShare && serverShare.source !== myPeerId) {
      return {
        role: 'offered',
        fileId,
        shareId: serverShare.id,
        senderPeerId: serverShare.source || '',
        senderName: serverShare.sourceName || 'Viewer',
        originOnline: serverShare.originOnline !== undefined ? serverShare.originOnline : Boolean(serverShare.source),
        swarm: Boolean(serverShare.originKey || serverShare.swarm),
        totalBytes: serverShare.size || 0,
        cachedBytes: 0,
        percent: 0,
        downloadBps: 0,
        uploadBps: 0,
        cachedRanges: [],
        status: 'offered',
        complete: false,
        shareAvailable: true,
      };
    }

    return null;
  }

  function getViewerTransferBadge(viewer, st) {
    if (!viewer || !st) return null;
    const myPeerId = st.you?.peerId;
    if (viewer.peerId && viewer.peerId === myPeerId) {
      let totalUp = 0;
      let totalDown = 0;
      for (const link of peers.values()) {
        const ps = link.peer?.getStats?.();
        if (!ps) continue;
        totalUp += ps.uploadBps || 0;
        totalDown += ps.downloadBps || 0;
      }
      if (totalUp >= 1024 && totalDown >= 1024) return { dir: 'both', upBps: totalUp, downBps: totalDown };
      if (totalUp >= 1024) return { dir: 'up', bps: totalUp };
      if (totalDown >= 1024) return { dir: 'down', bps: totalDown };
      if (isActiveFileCompleteLocally()) return { dir: 'complete' };
      return null;
    }
    // Truthfully display rates measured on our direct WebRTC link to this viewer.
    if (viewer.peerId && peers.has(viewer.peerId)) {
      const link = peers.get(viewer.peerId);
      const ps = link?.peer?.getStats?.();
      if (ps) {
        // If we are receiving bytes FROM them -> they are uploading (↑).
        // If we are sending bytes TO them -> they are downloading (↓).
        if ((ps.downloadBps || 0) >= 1024) return { dir: 'up', bps: ps.downloadBps };
        if ((ps.uploadBps || 0) >= 1024) return { dir: 'down', bps: ps.uploadBps };
      }
    }
    return null;
  }

  function isActiveFileCompleteLocally() {
    const fileId = state()?.media?.fileId;
    if (!fileId || !manager) return false;
    return Boolean(manager.getFileStats(fileId)?.complete);
  }

  globalThis.window?.addEventListener?.('pagehide', () => stop('', true, { clearCache: true }));

  return {
    capable,
    update,
    syncQueue,
    receive,
    heartbeat,
    beforeCopy,
    resume,
    onMediaReset,
    stop,
    onConnectionLost,
    prepareOriginSigner,
    registerConsentedFile,
    shareFile,
    stopSharingFile,
    watchFromSender,
    disconnectFile,
    retryFile,
    clearFileCache,
    setReceiveConsent,
    hasReceiveConsent: () => receiveConsent,
    setContributeConsent,
    getContributeConsent: () => contributeConsent,
    setUploadLimitBps,
    getUploadLimitBps: () => uploadLimitBps,
    setPreloadEnabled,
    getPreloadEnabled: () => preloadEnabled,
    setBufferedAhead,
    getFileTransferInfo,
    getViewerTransferBadge,
    getDiagnostics,
    getIceMode: () => activeIceConfig().iceMode,
    isActiveFileCompleteLocally,
    hasAnyRemoteShare: () => {
      const st = state();
      if (!st) return false;
      return allSharesFromState(st).some(s => s.source !== st.you?.peerId);
    },
  };
}
