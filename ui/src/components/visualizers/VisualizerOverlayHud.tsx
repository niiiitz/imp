import React, { useEffect, useRef, useState } from 'react';
import {
  defaultSimpClient,
  type SoundCloudComment,
  type TrackMetadata,
} from '@imp/client';
import { ImpIcon } from '../icons/ImpIcon';
import {
  getSceneDescriptor,
  type SafeAnchorPosition,
  type VisualizerEngine,
} from './sceneRegistry';

export interface FactoidBubbleItem {
  category: string;
  headline: string;
  body: string;
  source: string;
  start_sec: number;
  duration_sec: number;
  part_index?: number | null;
  part_total?: number | null;
}

interface VisualizerOverlayHudProps {
  activeEngine: VisualizerEngine;
  track: TrackMetadata | null;
  upNextTrack: TrackMetadata | null;
  positionMs: number;
  durationMs: number;
  activeLyricLine: string | null;
  nextLyricLine: string | null;
  activeComment: SoundCloudComment | null;
  factoidBubbles: FactoidBubbleItem[];
  suppressLyrics: boolean;
  suppressComments: boolean;
  suppressFactoids: boolean;
  isForegroundFaded: boolean;
  idleOpacityPct: number;
  oskOrModalOpen: boolean;
}

export function isValidAttributedComment(
  comment: SoundCloudComment | null | undefined,
): comment is SoundCloudComment {
  if (!comment || !comment.body || !comment.body.trim()) return false;
  const user = (comment.username || '').trim();
  if (!user) return false;
  const lower = user.toLowerCase();
  if (
    lower === 'listener' ||
    lower === 'anonymous' ||
    lower === 'unknown' ||
    lower === 'deleted'
  ) {
    return false;
  }
  return true;
}

function getAnchorStyle(
  anchor: SafeAnchorPosition,
  oskOrModalOpen: boolean,
): React.CSSProperties {
  const bottomOffset = oskOrModalOpen ? 190 : 88;
  const topOffset = 68;
  switch (anchor) {
    case 'top-left':
      return { top: topOffset, left: 36, alignItems: 'flex-start' };
    case 'top-center':
      return {
        top: topOffset,
        left: '50%',
        transform: 'translateX(-50%)',
        alignItems: 'center',
      };
    case 'top-right':
      return { top: topOffset, right: 36, alignItems: 'flex-end' };
    case 'bottom-left':
      return { bottom: bottomOffset, left: 36, alignItems: 'flex-start' };
    case 'bottom-right':
      return { bottom: bottomOffset, right: 36, alignItems: 'flex-end' };
    case 'bottom-center':
    default:
      return {
        bottom: bottomOffset,
        left: '50%',
        transform: 'translateX(-50%)',
        alignItems: 'center',
      };
  }
}

/**
 * Computes a soft VHS fade-in / fade-out envelope (0.0 .. 1.0) over `[startSec, endSec]`
 * with `fadeSec` ramps at both ends.
 */
function computeSoftVhsEnvelope(
  posSec: number,
  startSec: number,
  endSec: number,
  fadeSec: number,
): number {
  if (posSec < startSec || posSec > endSec) return 0;
  const fadeIn = Math.min(1, Math.max(0, (posSec - startSec) / Math.max(0.1, fadeSec)));
  const fadeOut = Math.min(1, Math.max(0, (endSec - posSec) / Math.max(0.1, fadeSec)));
  const raw = Math.min(fadeIn, fadeOut);
  // Smoothstep easing for warm analog CRT phosphor rise/decay
  return raw * raw * (3 - 2 * raw);
}

export const VisualizerOverlayHud: React.FC<VisualizerOverlayHudProps> = ({
  activeEngine,
  track,
  upNextTrack,
  positionMs,
  durationMs,
  factoidBubbles,
  suppressFactoids,
  isForegroundFaded,
  oskOrModalOpen,
}) => {
  const [livePosMs, setLivePosMs] = useState<number>(positionMs);
  const fadeIntroStartSecRef = useRef<number>(0.4);
  const lastTrackUriRef = useRef<string | undefined>(track?.uri);
  const prevFadedRef = useRef<boolean>(isForegroundFaded);

  // Sync initial / seek / pause snapshot position
  useEffect(() => {
    setLivePosMs(positionMs);
  }, [positionMs, track?.uri]);

  // Subscribe to real-time playback progress ticks so chyrons & factoids advance continuously while playing
  useEffect(() => {
    const unsub = defaultSimpClient.subscribeProgress((posMs) => {
      if (typeof posMs === 'number' && Number.isFinite(posMs)) {
        setLivePosMs(posMs);
      }
    });
    return unsub;
  }, []);

  const posSec = Math.max(0, livePosMs / 1000);

  // Reset intro window on track change, or trigger an 8s VHS intro window when the display first fades out
  if (track?.uri !== lastTrackUriRef.current) {
    lastTrackUriRef.current = track?.uri;
    fadeIntroStartSecRef.current = 0.4;
  }
  if (isForegroundFaded && !prevFadedRef.current) {
    // If display just faded out during the first 40s of the song, start the 8s VHS Intro Chyron right now!
    if (posSec > 2.0 && posSec < 40.0 && posSec > fadeIntroStartSecRef.current + 6.0) {
      fadeIntroStartSecRef.current = posSec;
    }
  }
  prevFadedRef.current = isForegroundFaded;

  if (!track) return null;

  const scene = getSceneDescriptor(activeEngine);
  const { safeZones } = scene;
  const durSec = Math.max(0, (durationMs || track.duration_ms || 0) / 1000);
  const remainingSec = durSec > 0 ? durSec - posSec : 999;

  // 1. MTV Cable-Broadcast VHS Track Intro Chyron — ONLY when display is faded out (`isForegroundFaded`)
  const introStart = fadeIntroStartSecRef.current;
  const introEnd = introStart + 8.2;
  const introEnv = isForegroundFaded
    ? computeSoftVhsEnvelope(posSec, introStart, introEnd, 1.35)
    : 0;
  const showMtvIntroChyron = introEnv > 0.01;

  // 2. MTV "UP NEXT" VHS Flyover Chyron — disabled per user preference
  const upNextEnv = 0;
  const showUpNextFlyover = false;
  void durationMs;
  void upNextTrack;

  // 3. VH1-Style "Pop-Up Video" Speech-Bubble Factoids (18s .. T-4s, alternating left/right per whole factoid)
  const activeFactoidIdx =
    !suppressFactoids && !showMtvIntroChyron && !showUpNextFlyover
      ? factoidBubbles.findIndex(
          (b) => posSec >= b.start_sec && posSec < b.start_sec + b.duration_sec,
        )
      : -1;
  const activeFactoid = activeFactoidIdx >= 0 ? factoidBubbles[activeFactoidIdx] : null;

  let wholeFactoidIdx = 0;
  for (let i = 1; i <= activeFactoidIdx; i++) {
    const prev = factoidBubbles[i - 1];
    const cur = factoidBubbles[i];
    const isContinuation =
      (cur.part_index ?? 1) > 1 &&
      prev.category === cur.category &&
      prev.headline === cur.headline &&
      prev.source === cur.source;
    if (!isContinuation) {
      wholeFactoidIdx++;
    }
  }
  const factoidSide: 'left' | 'right' = wholeFactoidIdx % 2 === 0 ? 'left' : 'right';

  const comicFontFamily =
    '"Comic Sans MS", "Chalkboard SE", "Comic Neue", "Marker Felt", "Trebuchet MS", cursive, sans-serif';

  const factoidEnv = activeFactoid
    ? computeSoftVhsEnvelope(
        posSec,
        activeFactoid.start_sec,
        activeFactoid.start_sec + activeFactoid.duration_sec,
        0.45,
      )
    : 0;

  const vhsChromaticShadow =
    '-1.3px 0 rgba(251, 113, 133, 0.62), 1.3px 0 rgba(56, 189, 248, 0.62), 0 2px 12px rgba(0, 0, 0, 0.95)';

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 2,
        overflow: 'hidden',
      }}
    >
      {/* 1. MTV Cable-Broadcast Soft VHS Track Intro Chyron (Faded-Out Display Mode, 1.5x Scaled) */}
      {showMtvIntroChyron && (
        <div
          style={{
            position: 'absolute',
            ...getAnchorStyle(safeZones.chyronAnchor, oskOrModalOpen),
            display: 'flex',
            alignItems: 'center',
            gap: 22,
            padding: '19px 32px 19px 24px',
            borderRadius: 16,
            backgroundImage:
              'repeating-linear-gradient(0deg, rgba(255,255,255,0.038) 0px, rgba(255,255,255,0.038) 1px, transparent 1px, transparent 3px), linear-gradient(90deg, rgba(8, 10, 18, 0.90) 0%, rgba(12, 15, 28, 0.80) 78%, rgba(12, 15, 28, 0.16) 100%)',
            borderLeft: '6px solid rgba(250, 204, 21, 0.88)',
            borderTop: '1px solid rgba(255, 255, 255, 0.16)',
            borderBottom: '1px solid rgba(56, 189, 248, 0.28)',
            boxShadow:
              '0 18px 44px rgba(0, 0, 0, 0.82), 0 0 28px rgba(56, 189, 248, 0.18)',
            maxWidth: 'min(780px, 88vw)',
            opacity: introEnv,
            filter: `blur(${((1 - introEnv) * 2.6).toFixed(2)}px)`,
            transform: `translateY(${((1 - introEnv) * 10).toFixed(1)}px)`,
          }}
        >
          {track.art_url && (
            <img
              src={track.art_url}
              alt=""
              style={{
                width: 84,
                height: 84,
                borderRadius: 11,
                objectFit: 'cover',
                flexShrink: 0,
                border: '1.5px solid rgba(255, 255, 255, 0.25)',
                boxShadow:
                  '-2.5px 0 10px rgba(251, 113, 133, 0.38), 2.5px 0 10px rgba(56, 189, 248, 0.38)',
              }}
            />
          )}
          <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div
              style={{
                fontSize: 14,
                fontFamily: '"JetBrains Mono", "Courier New", monospace',
                fontWeight: 800,
                letterSpacing: '0.16em',
                color: '#fde047',
                textTransform: 'uppercase',
                textShadow: vhsChromaticShadow,
              }}
            >
              IMP CABLE • {scene.shortLabel}
            </div>
            <div
              style={{
                fontSize: 22.5,
                fontWeight: 900,
                letterSpacing: '0.04em',
                color: '#f8fafc',
                textTransform: 'uppercase',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                textShadow: vhsChromaticShadow,
              }}
            >
              {track.artists?.join(', ') || 'Unknown Artist'}
            </div>
            <div
              style={{
                fontSize: 25.5,
                fontFamily: 'Georgia, "Times New Roman", serif',
                fontStyle: 'italic',
                fontWeight: 700,
                color: '#fef9c3',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                textShadow: vhsChromaticShadow,
              }}
            >
              “{track.title}”
            </div>
            {track.album && track.album !== 'Unknown Album' && (
              <div
                style={{
                  fontSize: 17.5,
                  fontWeight: 700,
                  color: '#cbd5e1',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  textShadow: '0 1px 6px rgba(0, 0, 0, 0.95)',
                }}
              >
                {track.album}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 2. MTV ~15s "UP NEXT" Soft VHS Flyover Chyron (Faded-Out Display Mode) */}
      {showUpNextFlyover && upNextTrack && (
        <div
          style={{
            position: 'absolute',
            ...getAnchorStyle(safeZones.chyronAnchor, oskOrModalOpen),
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            padding: '12px 20px 12px 15px',
            borderRadius: 12,
            backgroundImage:
              'repeating-linear-gradient(0deg, rgba(255,255,255,0.035) 0px, rgba(255,255,255,0.035) 1px, transparent 1px, transparent 3px), linear-gradient(90deg, rgba(8, 12, 22, 0.90) 0%, rgba(12, 18, 32, 0.78) 80%, rgba(12, 18, 32, 0.16) 100%)',
            borderLeft: '4px solid #38bdf8',
            borderTop: '1px solid rgba(255, 255, 255, 0.14)',
            borderBottom: '1px solid rgba(250, 204, 21, 0.25)',
            boxShadow: '0 14px 36px rgba(0, 0, 0, 0.82)',
            maxWidth: 'min(520px, 78vw)',
            opacity: upNextEnv,
            filter: `blur(${((1 - upNextEnv) * 2.4).toFixed(2)}px)`,
            transform: `translateY(${((1 - upNextEnv) * 8).toFixed(1)}px)`,
          }}
        >
          {upNextTrack.art_url && (
            <img
              src={upNextTrack.art_url}
              alt=""
              style={{
                width: 50,
                height: 50,
                borderRadius: 8,
                objectFit: 'cover',
                flexShrink: 0,
                border: '1px solid rgba(255,255,255,0.2)',
              }}
            />
          )}
          <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div
              style={{
                fontSize: 10,
                fontFamily: '"JetBrains Mono", "Courier New", monospace',
                fontWeight: 800,
                letterSpacing: '0.15em',
                color: '#38bdf8',
                textTransform: 'uppercase',
                textShadow: vhsChromaticShadow,
              }}
            >
              UP NEXT • {Math.max(1, Math.ceil(remainingSec))}S
            </div>
            <div
              style={{
                fontSize: 15.5,
                fontFamily: 'Georgia, "Times New Roman", serif',
                fontStyle: 'italic',
                fontWeight: 700,
                color: '#fef9c3',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                textShadow: vhsChromaticShadow,
              }}
            >
              “{upNextTrack.title}”
            </div>
            <div
              style={{
                fontSize: 12.5,
                fontWeight: 800,
                color: '#e2e8f0',
                textTransform: 'uppercase',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                textShadow: vhsChromaticShadow,
              }}
            >
              {upNextTrack.artists?.join(', ') || 'Unknown Artist'}
            </div>
          </div>
        </div>
      )}

      {/* 3. VH1-Style "Pop-Up Video" Speech Bubble (Elevated, Alternating Left/Right, 2x Comic Outlined Off-White) */}
      {activeFactoid && factoidEnv > 0.01 && (
        <div
          style={{
            position: 'absolute',
            bottom: oskOrModalOpen ? 'calc(190px + 14vh)' : 'calc(82px + 18vh)',
            left: factoidSide === 'left' ? '4.5vw' : undefined,
            right: factoidSide === 'right' ? '4.5vw' : undefined,
            display: 'flex',
            flexDirection: 'column',
            alignItems: factoidSide === 'left' ? 'flex-start' : 'flex-end',
            width: 'fit-content',
            maxWidth: 'min(760px, 76vw)',
            opacity: factoidEnv,
            filter:
              'drop-shadow(5px 5px 0 rgba(17, 17, 20, 0.88)) drop-shadow(0 10px 24px rgba(0, 0, 0, 0.42))',
            transform: `scale(${(0.92 + factoidEnv * 0.08).toFixed(3)}) translate(${((1 - factoidEnv) * (factoidSide === 'left' ? -18 : 18)).toFixed(1)}px, ${((1 - factoidEnv) * 8).toFixed(1)}px)`,
            transformOrigin: factoidSide === 'left' ? 'bottom left' : 'bottom right',
          }}
        >
          <div
            style={{
              position: 'relative',
              width: 'fit-content',
              maxWidth: '100%',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: '18px 28px 20px 28px',
              borderRadius: '30px',
              background: '#FAF7EE',
              border: '3.5px solid #141418',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                fontSize: 16,
                fontFamily: comicFontFamily,
                fontWeight: 800,
                color: '#52525b',
                letterSpacing: '0.05em',
                textTransform: 'uppercase',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <ImpIcon name="factoid" size={20} color="#b45309" />
                <span>
                  {activeFactoid.category} • {activeFactoid.source}
                </span>
              </span>
              {activeFactoid.part_total && activeFactoid.part_total > 1 && (
                <span
                  style={{
                    padding: '1px 10px',
                    borderRadius: 999,
                    background: '#FEF08A',
                    border: '2px solid #141418',
                    color: '#141418',
                    fontSize: 15,
                    fontWeight: 800,
                    lineHeight: 1.25,
                  }}
                >
                  {activeFactoid.part_index || 1}/{activeFactoid.part_total}
                </span>
              )}
            </div>
            <div
              style={{
                fontSize: 'clamp(31px, 3.6vw, 37px)',
                fontFamily: comicFontFamily,
                fontWeight: 700,
                color: '#141418',
                lineHeight: 1.24,
              }}
            >
              {activeFactoid.body}
            </div>
          </div>
          {/* Speech Bubble Pointer Tail (Offset Toward Active Side) */}
          <svg
            width="36"
            height="22"
            viewBox="0 0 36 22"
            style={{
              marginTop: -3.5,
              marginLeft: factoidSide === 'left' ? 44 : 0,
              marginRight: factoidSide === 'right' ? 44 : 0,
              zIndex: 1,
              display: 'block',
            }}
          >
            <path
              d={factoidSide === 'left' ? 'M2 0 L34 0 L6 20 Z' : 'M2 0 L34 0 L30 20 Z'}
              fill="#FAF7EE"
            />
            <path
              d={factoidSide === 'left' ? 'M3 0 L6 19 L33 0' : 'M3 0 L30 19 L33 0'}
              fill="none"
              stroke="#141418"
              strokeWidth="3.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      )}
    </div>
  );
};
