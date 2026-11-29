import React, { useLayoutEffect, useRef, useState } from 'react';
import { defaultSimpClient } from '@imp/client';
import { type TrackLyricsResponse } from '../../drivers/appleApi';

export interface PlayerLyricsOverlayProps {
  hidden: boolean;
  isVideoTrack: boolean;
  lyricsKaraokeEnabled: boolean;
  karaokeModeActive?: boolean;
  suppressLyrics: boolean;
  lyricsData: TrackLyricsResponse | null;
  activeLyricIdx: number;
  playerScale: number;
  videoTheatreExpanded: boolean;
  hasUpNext: boolean;
  isForegroundFaded: boolean;
  isDesktopScreensaver: boolean;
}

export const PlayerLyricsOverlay: React.FC<PlayerLyricsOverlayProps> = ({
  hidden,
  isVideoTrack,
  lyricsKaraokeEnabled,
  karaokeModeActive = false,
  suppressLyrics,
  lyricsData,
  activeLyricIdx,
  playerScale,
  videoTheatreExpanded,
  hasUpNext,
  isForegroundFaded,
  isDesktopScreensaver,
}) => {
  const lyricsOuterRef = useRef<HTMLDivElement | null>(null);
  const lyricsInnerRef = useRef<HTMLDivElement | null>(null);
  const [karaokeFitScale, setKaraokeFitScale] = useState<number>(1);

  useLayoutEffect(() => {
    if (!karaokeModeActive || !lyricsKaraokeEnabled || isVideoTrack || hidden) {
      setKaraokeFitScale(1);
      return;
    }

    const measure = () => {
      const outerEl = lyricsOuterRef.current;
      const innerEl = lyricsInnerRef.current;
      if (!outerEl || !innerEl) return;
      const outerW = outerEl.clientWidth || window.innerWidth * 0.9;
      const naturalW = innerEl.scrollWidth || 0;
      if (naturalW <= 0 || outerW <= 0) {
        setKaraokeFitScale(1.5);
        return;
      }
      const rawScale = (outerW - 36) / naturalW;
      const clamped = Math.max(0.72, Math.min(2.65, rawScale));
      setKaraokeFitScale(clamped);
    };

    measure();
    const outerEl = lyricsOuterRef.current;
    const ro =
      typeof ResizeObserver !== 'undefined' && outerEl ? new ResizeObserver(measure) : null;
    if (ro && outerEl) ro.observe(outerEl);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [
    karaokeModeActive,
    lyricsKaraokeEnabled,
    isVideoTrack,
    hidden,
    activeLyricIdx,
    lyricsData,
    videoTheatreExpanded,
  ]);

  if (isVideoTrack) return null;

  const showLyricsBubble = Boolean(
    lyricsKaraokeEnabled &&
      !suppressLyrics &&
      lyricsData &&
      (lyricsData.synced_lines.length > 0 || lyricsData.instrumental)
  );
  if (!showLyricsBubble || !lyricsData) return null;

  return (
    <div
      ref={lyricsOuterRef}
      style={{
        position: 'absolute',
        top: !isDesktopScreensaver && !isForegroundFaded && hasUpNext ? 62 : 24,
        left: karaokeModeActive ? '5%' : 48,
        right: karaokeModeActive ? '5%' : 48,
        zIndex: 4,
        pointerEvents: 'none',
        display: 'flex',
        justifyContent: 'center',
        opacity: 1,
        transition: 'top 320ms ease',
      }}
    >
      <div
        ref={lyricsInnerRef}
        style={{
          width: 'fit-content',
          maxWidth: karaokeModeActive ? 'none' : '100%',
          padding: '6px 18px',
          borderRadius: 12,
          background: 'rgba(8, 9, 14, 0.82)',
          boxShadow: '0 6px 20px rgba(0, 0, 0, 0.88)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 2,
          textAlign: 'center',
          boxSizing: 'border-box',
          pointerEvents: 'auto',
          transition: 'opacity 200ms ease, transform 160ms ease-out',
          transform: karaokeModeActive
            ? `scale(${karaokeFitScale})`
            : !videoTheatreExpanded && playerScale > 1.02
            ? `scale(${playerScale})`
            : undefined,
          transformOrigin: 'top center',
        }}
      >
        {lyricsData.instrumental ? (
          <div
            style={{
              fontSize: 13,
              fontFamily: 'monospace',
              color: 'var(--imp-accent-active-text, #f5e1be)',
              fontWeight: 700,
              textShadow: '0 1px 4px rgba(0, 0, 0, 0.98)',
            }}
          >
            🎵 Instrumental Track
          </div>
        ) : (
          <>
            {activeLyricIdx >= 0 && lyricsData.synced_lines[activeLyricIdx] ? (
              <div
                onClick={() => {
                  const line = lyricsData.synced_lines[activeLyricIdx];
                  if (line) defaultSimpClient.seek(line.timestamp_ms);
                }}
                title="Click to replay this lyric line"
                style={{
                  maxWidth: karaokeModeActive ? 'none' : '100%',
                  fontSize: 15,
                  fontWeight: 800,
                  color: 'var(--imp-accent-active-text, #f5e1be)',
                  textShadow: '0 1px 6px rgba(0, 0, 0, 0.98)',
                  overflow: karaokeModeActive ? 'visible' : 'hidden',
                  textOverflow: karaokeModeActive ? 'clip' : 'ellipsis',
                  whiteSpace: 'nowrap',
                  cursor: 'pointer',
                }}
              >
                {lyricsData.synced_lines[activeLyricIdx].text}
              </div>
            ) : (
              <div
                style={{
                  maxWidth: karaokeModeActive ? 'none' : '100%',
                  fontSize: 13.5,
                  fontFamily: 'monospace',
                  color: '#9ca3af',
                  textShadow: '0 1px 4px rgba(0, 0, 0, 0.98)',
                  overflow: karaokeModeActive ? 'visible' : 'hidden',
                  textOverflow: karaokeModeActive ? 'clip' : 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {lyricsData.synced_lines[0]?.text || '♪ …'}
              </div>
            )}
            {lyricsData.synced_lines[activeLyricIdx + 1] && (
              <div
                onClick={() => {
                  const nextLine = lyricsData.synced_lines[activeLyricIdx + 1];
                  if (nextLine) defaultSimpClient.seek(nextLine.timestamp_ms);
                }}
                title="Click to jump to next lyric line"
                style={{
                  maxWidth: karaokeModeActive ? 'none' : '100%',
                  fontSize: 12,
                  color: '#8e8e99',
                  textShadow: '0 1px 4px rgba(0, 0, 0, 0.98)',
                  overflow: karaokeModeActive ? 'visible' : 'hidden',
                  textOverflow: karaokeModeActive ? 'clip' : 'ellipsis',
                  whiteSpace: 'nowrap',
                  cursor: 'pointer',
                }}
              >
                {lyricsData.synced_lines[activeLyricIdx + 1].text}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
