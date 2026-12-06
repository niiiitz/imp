import { useEffect, useRef } from 'react';
import { defaultSimpClient, type DspConfigEventPayload } from '@imp/client';
import {
  checkWidevineDrm,
  ensureMusicKitConfigured,
  mapAppleItemToTrack,
  resolveReplacementCatalogSongId,
} from './appleApi';
import { AppleWorkerWebAudioDsp } from './appleWorkerDsp';

/**
 * React hook that binds the MusicKit JS v3 EME playback worker to `simp --daemon` (`AudioOrchestrator`).
 * Isolated into `appleWorker.ts` so it can be swapped or disabled cleanly as native Rust Widevine CDM matures.
 */
export function useAppleMusicWorker(): void {
  const mkRef = useRef<any>(null);
  const configuringPromiseRef = useRef<Promise<any | null> | null>(null);
  const listenersBoundRef = useRef(false);
  const loadSeqRef = useRef(0);
  const isLoadingRef = useRef(false);
  const lastEndedSeqRef = useRef(-1);
  const lastLoadedUriRef = useRef<string | null>(null);
  const lastLoadedPosMsRef = useRef<number>(0);
  const suppressPauseReportUntilRef = useRef<number>(0);

  useEffect(() => {
    let cancelled = false;
    const isAppleEngineActive = () =>
      defaultSimpClient.getState().active_engine === 'apple_music';
    const isDedicatedWorker =
      typeof window !== 'undefined' &&
      (new URLSearchParams(window.location.search).get('worker') === 'apple' ||
        window.location.pathname.startsWith('/apple-worker'));

    const workerDsp = new AppleWorkerWebAudioDsp(isDedicatedWorker);
    let latestDspConfig: DspConfigEventPayload = {
      eq_enabled: false,
      eq_preset: 'flat',
      preamp_db: 0,
      bands_db: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      vocal_mode: 'off',
      vocal_strength: 0.9,
    };
    const syncDspNow = () => {
      const audioEl =
        typeof document !== 'undefined'
          ? (document.getElementById('apple-music-player') as HTMLAudioElement | null)
          : null;
      workerDsp.sync(audioEl, latestDspConfig);
    };

    const bindMusicKitEvents = (mk: any) => {
      if (listenersBoundRef.current || !window.MusicKit) return;
      listenersBoundRef.current = true;
      const Events = window.MusicKit.Events;
      const States = window.MusicKit.PlaybackStates;

      const readPrecisePlaybackMs = (): { posMs: number; durMs: number } => {
        const audioEl = document.getElementById('apple-music-player') as HTMLAudioElement | null;
        const rawPosSec =
          audioEl && Number.isFinite(audioEl.currentTime) && audioEl.currentTime > 0
            ? audioEl.currentTime
            : Number(mk.currentPlaybackTime || 0);
        const rawDurSec =
          audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0
            ? audioEl.duration
            : Number(mk.currentPlaybackDuration || 0);
        return {
          posMs: Math.round(rawPosSec * 1000),
          durMs: Math.round(rawDurSec * 1000),
        };
      };

      const reportCurrentItemIfAny = (stateName: 'playing' | 'paused' = 'playing') => {
        const item = mk.nowPlayingItem;
        const { posMs, durMs } = readPrecisePlaybackMs();
        const mapped = item ? mapAppleItemToTrack(item) : null;
        if (mapped && durMs > 0 && mapped.duration_ms === 0) {
          mapped.duration_ms = durMs;
        }
        defaultSimpClient.reportAppleWorkerEvent(
          stateName,
          posMs,
          mapped,
          mapped?.duration_ms || durMs || null,
          'apple_worker'
        );
      };

      mk.addEventListener(Events.playbackStateDidChange, () => {
        const st = mk.playbackState;
        const { posMs, durMs } = readPrecisePlaybackMs();

        if (st === States.playing) {
          isLoadingRef.current = false;
          if (!isAppleEngineActive()) {
            mk.pause().catch(() => {});
            return;
          }
          syncDspNow();
          reportCurrentItemIfAny('playing');
          return;
        }

        // Ignore transient stopped/paused/ended events fired while `mk.setQueue` tears down the previous track
        if (isLoadingRef.current) {
          return;
        }

        if (st === States.paused) {
          workerDsp.reportPausedOrInactive();
          if (
            isAppleEngineActive() &&
            performance.now() >= suppressPauseReportUntilRef.current
          ) {
            defaultSimpClient.reportAppleWorkerEvent(
              'paused',
              posMs,
              null,
              durMs,
              'apple_worker'
            );
          }
        } else if (st === States.completed || st === States.ended) {
          if (!isAppleEngineActive()) return;
          workerDsp.reportPausedOrInactive();
          // Deduplicate `completed` (10) followed by `ended` (6) for the same track load
          if (lastEndedSeqRef.current !== loadSeqRef.current) {
            lastEndedSeqRef.current = loadSeqRef.current;
            defaultSimpClient.reportAppleWorkerEvent(
              'ended',
              posMs,
              null,
              durMs,
              'apple_worker'
            );
          }
        }
      });

      mk.addEventListener(Events.playbackTimeDidChange, () => {
        if (isLoadingRef.current || !isAppleEngineActive()) return;
        const { posMs, durMs } = readPrecisePlaybackMs();
        defaultSimpClient.reportAppleWorkerEvent(
          'time_update',
          posMs,
          null,
          durMs,
          'apple_worker'
        );
      });

      mk.addEventListener(Events.nowPlayingItemDidChange, () => {
        if (isLoadingRef.current || !isAppleEngineActive()) return;
        if (mk.nowPlayingItem) {
          reportCurrentItemIfAny('playing');
        }
      });
    };

    let lastAppliedSinkLabel = '';
    let deviceLabelsUnlocked = false;
    const syncWorkerAudioSink = async () => {
      if (!isDedicatedWorker || typeof window === 'undefined') return;
      const audioEl = document.getElementById('apple-music-player') as
        | (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> })
        | null;
      if (!audioEl || typeof audioEl.setSinkId !== 'function') return;
      if (workerDsp.isActive()) {
        if (lastAppliedSinkLabel) {
          lastAppliedSinkLabel = '';
          await audioEl.setSinkId('').catch(() => {});
        }
        return;
      }
      try {
        const res = await fetch('/api/dsp');
        const json = await res.json().catch(() => null);
        const desiredLabel = String(json?.tap_status?.worker_sink_label || '').trim();
        if (desiredLabel === lastAppliedSinkLabel) return;
        if (!desiredLabel) {
          lastAppliedSinkLabel = '';
          await audioEl.setSinkId('').catch(() => {});
          return;
        }
        let devices = await navigator.mediaDevices?.enumerateDevices?.();
        if (!Array.isArray(devices)) return;
        const hasOutputLabels = devices.some(
          (d) => d.kind === 'audiooutput' && d.label.trim().length > 0
        );
        if (!hasOutputLabels && !deviceLabelsUnlocked && navigator.mediaDevices?.getUserMedia) {
          deviceLabelsUnlocked = true;
          try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            stream.getTracks().forEach((t) => t.stop());
            devices = (await navigator.mediaDevices.enumerateDevices?.()) ?? devices;
          } catch {
            // Continue with whatever labels WebView2 exposed
          }
        }
        const needle = desiredLabel.toLowerCase();
        const target = devices.find(
          (d) =>
            d.kind === 'audiooutput' &&
            (d.label.toLowerCase().includes(needle) || needle.includes(d.label.toLowerCase()))
        );
        if (target?.deviceId) {
          await audioEl.setSinkId(target.deviceId);
          lastAppliedSinkLabel = desiredLabel;
        }
      } catch {
        // Ignore transient sink discovery issues when worker audio element is not yet active
      }
    };

    const sinkPollTimer = isDedicatedWorker
      ? window.setInterval(() => {
          void syncWorkerAudioSink();
        }, 1500)
      : null;

    fetch('/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled) return;
        workerDsp.setEnabledForPlatform(j?.platform === 'windows');
        syncDspNow();
      })
      .catch(() => {});

    fetch('/api/dsp')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled || !j?.data) return;
        latestDspConfig = j.data as DspConfigEventPayload;
        syncDspNow();
      })
      .catch(() => {});

    const unsubDsp = defaultSimpClient.subscribeDsp((cfg) => {
      latestDspConfig = cfg;
      syncDspNow();
    });

    const ensureInstance = async (): Promise<any | null> => {
      if (mkRef.current) return mkRef.current;
      if (configuringPromiseRef.current) {
        return configuringPromiseRef.current;
      }

      const initPromise = (async () => {
        try {
          const cfg = await defaultSimpClient.getAppleMusicAuthConfig();
          if (!cfg.configured || !cfg.developer_token || cancelled) return null;

          if (cfg.headless_worker_active && !isDedicatedWorker) {
            if (mkRef.current) {
              try {
                await mkRef.current.stop();
              } catch {
                // ignore
              }
              mkRef.current = null;
            }
            return null;
          }

          if (mkRef.current) return mkRef.current;

          const hasDrm = await checkWidevineDrm();
          if (!hasDrm && !isDedicatedWorker && cfg.headless_worker_active) {
            console.info(
              '[IMP AppleMusicDriver] Browser lacks EME CDM; delegating audio to headless worker.'
            );
            return null;
          }

          const mk = await ensureMusicKitConfigured(cfg.developer_token, cfg.music_user_token);
          mkRef.current = mk;
          bindMusicKitEvents(mk);
          defaultSimpClient.reportAppleWorkerEvent('worker_ready', 0, null, null, 'apple_worker');
          return mk;
        } finally {
          configuringPromiseRef.current = null;
        }
      })();

      configuringPromiseRef.current = initPromise;
      return initPromise;
    };

    defaultSimpClient
      .getAppleMusicAuthConfig()
      .then(async (cfg) => {
        if (cfg.configured && cfg.apple_authenticated && cfg.developer_token) {
          await ensureInstance().catch(() => {});
        }
      })
      .catch(() => {});

    const unsubState = defaultSimpClient.subscribeState((snap) => {
      if (snap.apple_authenticated && !mkRef.current) {
        ensureInstance().catch(() => {});
      }
    });

    const unsubSink = defaultSimpClient.subscribeAppleSink(async (cmd) => {
      try {
        if (cmd.action === 'unauthorize') {
          try {
            if (mkRef.current) {
              await mkRef.current.stop?.().catch(() => {});
              await mkRef.current.unauthorize?.().catch(() => {});
              mkRef.current = null;
            }
          } catch {
            // ignore
          }
          return;
        }

        const mk = await ensureInstance();
        if (!mk) return;

        if (cmd.volume != null) {
          mk.volume = Math.max(0, Math.min(1, cmd.volume));
        }

        const States = window.MusicKit?.PlaybackStates;

        switch (cmd.action) {
          case 'load_and_play': {
            if (!cmd.uri) return;
            suppressPauseReportUntilRef.current = 0;
            lastLoadedUriRef.current = cmd.uri;
            lastLoadedPosMsRef.current = cmd.position_ms || 0;
            const mySeq = ++loadSeqRef.current;
            isLoadingRef.current = true;

            if (mySeq !== loadSeqRef.current) return;

            if (cmd.uri.startsWith('applemusic:station:')) {
              const stationId = cmd.uri.replace(/^applemusic:station:/, '');
              await mk.setQueue({
                station: stationId,
                startPlaying: true,
              });
              if (mySeq !== loadSeqRef.current) return;
              if (!isAppleEngineActive()) {
                isLoadingRef.current = false;
                await mk.pause().catch(() => {});
                return;
              }
              if (mk.playbackState !== States?.playing) {
                await mk.play().catch(() => {});
              }
              isLoadingRef.current = false;
              const item = mk.nowPlayingItem;
              if (item) {
                const mapped = mapAppleItemToTrack(item);
                if (mapped) {
                  defaultSimpClient.reportAppleWorkerEvent(
                    'playing',
                    0,
                    mapped,
                    mapped.duration_ms,
                    'apple_worker'
                  );
                }
              }
              break;
            }

            let rawId = cmd.uri
              .replace(/^applemusic:(song|track):/, '')
              .replace(/^applemusic:/, '');

            if (rawId.startsWith('i.')) {
              const resolved = await resolveReplacementCatalogSongId(rawId);
              if (resolved) rawId = resolved;
              if (mySeq !== loadSeqRef.current) return;
            }

            const attemptQueueAndWait = async (songId: string) => {
              const queueArg = songId.startsWith('i.')
                ? { librarySong: songId, startPlaying: true }
                : { song: songId, startPlaying: true };
              await mk.setQueue(queueArg);
              if (mySeq !== loadSeqRef.current) return;
              for (let attempt = 0; attempt < 18; attempt++) {
                if (mySeq !== loadSeqRef.current) return;
                const audioElNow = document.getElementById('apple-music-player') as HTMLAudioElement | null;
                if (
                  mk.playbackState === States?.playing ||
                  Boolean(audioElNow && !audioElNow.paused && audioElNow.currentTime > 0)
                ) {
                  break;
                }
                await new Promise((r) => setTimeout(r, 125));
              }
              if (mySeq !== loadSeqRef.current) return;
              if (cmd.position_ms && cmd.position_ms > 0) {
                await mk.seekToTime(cmd.position_ms / 1000).catch(() => {});
              }
              if (mk.playbackState !== States?.playing) {
                try {
                  await mk.play();
                } catch (playErr: any) {
                  const errMsg = String(playErr?.message || playErr || '');
                  if (
                    playErr?.name === 'NotAllowedError' ||
                    errMsg.includes("didn't interact") ||
                    errMsg.includes('play() failed')
                  ) {
                    isLoadingRef.current = false;
                    defaultSimpClient.reportAppleWorkerEvent(
                      'paused',
                      cmd.position_ms || 0,
                      null,
                      null,
                      'apple_worker'
                    );
                    return;
                  }
                  throw playErr;
                }
              }
            };

            try {
              await attemptQueueAndWait(rawId);
              if (
                mySeq === loadSeqRef.current &&
                mk.playbackState !== States?.playing &&
                mk.playbackState !== States?.loading &&
                mk.playbackState !== States?.waiting
              ) {
                const replacementId = await resolveReplacementCatalogSongId(rawId);
                if (replacementId && replacementId !== rawId && mySeq === loadSeqRef.current) {
                  await attemptQueueAndWait(replacementId);
                }
              }
            } catch (firstErr: any) {
              const firstMsg = String(firstErr?.message || firstErr || '');
              if (
                firstErr?.name === 'NotAllowedError' ||
                firstMsg.includes("didn't interact") ||
                firstMsg.includes('play() failed')
              ) {
                isLoadingRef.current = false;
                defaultSimpClient.reportAppleWorkerEvent(
                  'paused',
                  cmd.position_ms || 0,
                  null,
                  null,
                  'apple_worker'
                );
                break;
              }
              console.warn('[IMP AppleMusicDriver] First setQueue/play attempt failed, checking catalog fallback:', firstErr);
              if (mySeq !== loadSeqRef.current) return;
              const replacementId = await resolveReplacementCatalogSongId(rawId);
              const retryId = replacementId || rawId;
              if (mySeq !== loadSeqRef.current) return;
              await mk.setQueue({ song: retryId, startPlaying: false });
              if (mySeq !== loadSeqRef.current) return;
              await mk.play().catch((e: any) => {
                const msg = String(e?.message || e || '');
                if (
                  e?.name === 'NotAllowedError' ||
                  msg.includes("didn't interact") ||
                  msg.includes('play() failed')
                ) {
                  defaultSimpClient.reportAppleWorkerEvent(
                    'paused',
                    cmd.position_ms || 0,
                    null,
                    null,
                    'apple_worker'
                  );
                }
              });
            }

            if (mySeq !== loadSeqRef.current) return;
            if (!isAppleEngineActive()) {
              isLoadingRef.current = false;
              await mk.pause().catch(() => {});
              return;
            }

            const audioEl = document.getElementById('apple-music-player') as HTMLAudioElement | null;
            if (audioEl) {
              audioEl.muted = false;
              if (cmd.volume != null) {
                audioEl.volume = Math.max(0, Math.min(1, cmd.volume));
              }
              if (audioEl.paused && mk.playbackState !== States?.loading && mk.playbackState !== States?.waiting) {
                await audioEl.play().catch(() => {});
              }
              syncDspNow();
              void syncWorkerAudioSink();
            }

            isLoadingRef.current = false;
            const item = mk.nowPlayingItem;
            if (item) {
              const mapped = mapAppleItemToTrack(item);
              if (mapped) {
                const livePosSec =
                  audioEl && Number.isFinite(audioEl.currentTime) && audioEl.currentTime > 0
                    ? audioEl.currentTime
                    : Number(mk.currentPlaybackTime || 0);
                const livePosMs = Math.max(
                  cmd.position_ms || 0,
                  Math.round(livePosSec * 1000)
                );
                defaultSimpClient.reportAppleWorkerEvent(
                  'playing',
                  livePosMs,
                  mapped,
                  mapped.duration_ms,
                  'apple_worker'
                );
              }
            }
            break;
          }
          case 'play': {
            if (!mk.nowPlayingItem && (cmd.uri || lastLoadedUriRef.current)) {
              const fallbackUri = cmd.uri || lastLoadedUriRef.current!;
              const fallbackPos = cmd.position_ms ?? lastLoadedPosMsRef.current ?? 0;
              let rawId = fallbackUri
                .replace(/^applemusic:(song|track):/, '')
                .replace(/^applemusic:/, '');
              if (rawId.startsWith('i.')) {
                const resolved = await resolveReplacementCatalogSongId(rawId);
                if (resolved) rawId = resolved;
              }
              await mk.setQueue(
                rawId.startsWith('i.')
                  ? { librarySong: rawId, startPlaying: true }
                  : { song: rawId, startPlaying: true }
              );
              if (fallbackPos > 0) {
                await mk.seekToTime(fallbackPos / 1000).catch(() => {});
              }
            }
            await mk.play();
            const audioEl = document.getElementById('apple-music-player') as HTMLAudioElement | null;
            if (audioEl && audioEl.paused) {
              await audioEl.play().catch(() => {});
            }
            syncDspNow();
            break;
          }
          case 'pause':
            suppressPauseReportUntilRef.current = performance.now() + 1000;
            workerDsp.reportPausedOrInactive();
            await mk.pause();
            break;
          case 'seek':
            if (!isAppleEngineActive()) break;
            if (cmd.position_ms != null) {
              await mk.seekToTime(cmd.position_ms / 1000);
            }
            break;
          case 'set_volume': {
            if (cmd.volume != null) {
              const v = Math.max(0, Math.min(1, cmd.volume));
              mk.volume = v;
              const audioEl = document.getElementById('apple-music-player') as HTMLAudioElement | null;
              if (audioEl) audioEl.volume = v;
            }
            break;
          }
        }
      } catch (err) {
        isLoadingRef.current = false;
        console.warn('AppleMusicDriver command failed:', err);
      }
    });

    return () => {
      cancelled = true;
      if (sinkPollTimer !== null) {
        window.clearInterval(sinkPollTimer);
      }
      unsubDsp();
      unsubState();
      unsubSink();
      workerDsp.dispose();
    };
  }, []);
}

