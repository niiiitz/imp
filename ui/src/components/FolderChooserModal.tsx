import React, { useEffect, useRef, useState } from 'react';
import { resolveDaemonUrl } from '../api/servicesCacheApi';
import { ImpIcon } from './icons/ImpIcon';

function computeOptimisticParentPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  // Windows UNC path: \\server\share or \\server\share\sub...
  if (trimmed.startsWith('\\\\')) {
    const clean = trimmed.replace(/[\\/]+$/, '');
    const parts = clean.slice(2).split(/[\\/]+/).filter(Boolean);
    if (parts.length <= 2) return null;
    return `\\\\${parts.slice(0, -1).join('\\')}`;
  }

  // Windows drive path: X:\ or X:\Sub...
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const drive = trimmed[0].toUpperCase();
    const rest = trimmed.slice(2).replace(/[\\/]+$/, '');
    const parts = rest.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.length === 1) return `${drive}:\\`;
    return `${drive}:\\${parts.slice(0, -1).join('\\')}`;
  }

  // POSIX path: / or /a/b
  if (trimmed === '/') return null;
  const cleanPosix = trimmed.replace(/\/+$/, '');
  if (!cleanPosix) return null;
  const idx = cleanPosix.lastIndexOf('/');
  if (idx <= 0) return '/';
  return cleanPosix.slice(0, idx);
}

interface FsRootItem {
  label: string;
  path: string;
  kind: string;
}

interface FsDirEntry {
  name: string;
  path: string;
  media_count: number;
}

interface FolderChooserModalProps {
  open: boolean;
  initialPath?: string;
  onSelectFolder: (folderPath: string, suggestedLabel: string) => void;
  onClose: () => void;
  applyFocusMarker?: (el: HTMLElement | null) => void;
}

export const FolderChooserModal: React.FC<FolderChooserModalProps> = ({
  open,
  initialPath,
  onSelectFolder,
  onClose,
  applyFocusMarker,
}) => {
  const [roots, setRoots] = useState<FsRootItem[]>([]);
  const [currentPath, setCurrentPath] = useState<string>('');
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [mediaFileCount, setMediaFileCount] = useState<number>(0);
  const [directories, setDirectories] = useState<FsDirEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef<number>(0);

  const abortPendingListing = () => {
    requestSeqRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  };

  const handleClose = () => {
    abortPendingListing();
    onClose();
  };

  const loadDirectory = async (pathToLoad?: string) => {
    abortPendingListing();
    const reqId = requestSeqRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const trimmedPath = pathToLoad?.trim();
    if (trimmedPath) {
      setCurrentPath(trimmedPath);
      setParentPath(computeOptimisticParentPath(trimmedPath));
      setMediaFileCount(0);
      setDirectories([]);
    }

    setLoading(true);
    setError(null);
    try {
      const q = trimmedPath ? `?path=${encodeURIComponent(trimmedPath)}` : '';
      const resp = await fetch(resolveDaemonUrl(`/api/fs/list${q}`), {
        signal: controller.signal,
      });
      const json = await resp.json();
      if (reqId !== requestSeqRef.current || controller.signal.aborted) return;
      if (json?.ok && json.data) {
        setCurrentPath(json.data.current_path || '');
        setParentPath(json.data.parent_path || null);
        setMediaFileCount(json.data.media_file_count || 0);
        setDirectories(Array.isArray(json.data.directories) ? json.data.directories : []);
      } else {
        setError(json?.error || 'Unable to list directory');
      }
    } catch (e: any) {
      if (
        controller.signal.aborted ||
        reqId !== requestSeqRef.current ||
        e?.name === 'AbortError'
      ) {
        return;
      }
      setError(e?.message || 'Failed to browse filesystem');
    } finally {
      if (reqId === requestSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      abortPendingListing();
      return;
    }
    fetch(resolveDaemonUrl('/api/fs/roots'))
      .then((r) => r.json())
      .then((json) => {
        if (json?.ok && Array.isArray(json.roots)) {
          setRoots(json.roots);
        }
      })
      .catch(() => {});
    loadDirectory(initialPath?.trim() || undefined);
    return () => {
      abortPendingListing();
    };
  }, [open]);

  // Whenever directory contents finish loading while open, place gamepad focus on the first subfolder
  // (or on `Select This Folder` if this directory has no subfolders).
  useEffect(() => {
    if (!open || loading) return;
    const t = window.setTimeout(() => {
      const firstDir = document.querySelector<HTMLElement>(
        '[data-folder-chooser-modal="true"] [data-folder-col="dirs"] button:not([disabled])'
      );
      const selectBtn = document.querySelector<HTMLElement>(
        '[data-folder-chooser-modal="true"] [data-folder-select="true"]:not([disabled])'
      );
      const activeRoot = document.querySelector<HTMLElement>(
        '[data-folder-chooser-modal="true"] [data-folder-root-active="true"]:not([disabled])'
      );
      const target = firstDir || selectBtn || activeRoot;
      if (!target) return;
      if (applyFocusMarker) {
        applyFocusMarker(target);
      } else {
        document
          .querySelectorAll<HTMLElement>('[data-simp-active-focus="true"], .simp-gpfocus')
          .forEach((node) => {
            if (node !== target) {
              node.removeAttribute('data-simp-active-focus');
              node.classList.remove('simp-gpfocus');
            }
          });
        target.setAttribute('data-simp-active-focus', 'true');
        target.classList.add('simp-gpfocus');
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }, 30);
    return () => window.clearTimeout(t);
  }, [open, loading, currentPath, directories.length, applyFocusMarker]);

  if (!open) return null;

  const suggestedLabel = (() => {
    const cleaned = currentPath.replace(/[\\/]+$/, '');
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || currentPath || 'Local Folder';
  })();

  return (
    <div
      data-modal-root="true"
      data-folder-chooser-modal="true"
      onClick={handleClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9960,
        background: 'rgba(4, 7, 13, 0.85)',
        backdropFilter: 'blur(14px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(760px, 95vw)',
          height: 'min(540px, 86vh)',
          borderRadius: 10,
          background: 'var(--imp-surface-panel, #161920)',
          border: '1px solid var(--imp-border-strong, rgba(255, 255, 255, 0.16))',
          boxShadow: '0 24px 60px rgba(0, 0, 0, 0.85)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          color: 'var(--imp-text-primary, #eef0f4)',
        }}
      >
        {/* Top Bar */}
        <div
          data-folder-col="header"
          style={{
            padding: '14px 18px',
            borderBottom: '1px solid rgba(255,255,255,0.08)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 9,
                background: 'rgba(52, 211, 153, 0.14)',
                border: '1px solid rgba(52, 211, 153, 0.42)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#34d399',
              }}
            >
              <ImpIcon name="folder" size={16} />
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 800 }}>Browse Local Media Folders</div>
              <div style={{ fontSize: 11, color: '#94a3b8' }}>
                Navigate with D-Pad or mouse · A Open · Y Up · X Select · B Cancel
              </div>
            </div>
          </div>

          <button
            data-focusable="true"
            data-folder-chooser-close="true"
            onClick={handleClose}
            style={{
              padding: '6px 11px',
              borderRadius: 8,
              border: '1px solid rgba(255,255,255,0.14)',
              background: 'rgba(255,255,255,0.06)',
              color: '#cbd5e1',
              fontSize: 12,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <ImpIcon name="close" size={13} />
            Cancel
            <span className="simp-gp-badge" style={{ fontSize: 10, opacity: 0.8 }}>
              B
            </span>
          </button>
        </div>

        {/* Breadcrumb / Current Path Bar */}
        <div
          data-folder-col="header"
          style={{
            padding: '10px 18px',
            background: 'rgba(0, 0, 0, 0.28)',
            borderBottom: '1px solid rgba(255,255,255,0.07)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
            <button
              data-focusable="true"
              data-folder-up="true"
              disabled={!parentPath || parentPath === currentPath}
              onClick={() => parentPath && loadDirectory(parentPath)}
              style={{
                padding: '5px 10px',
                borderRadius: 7,
                border: '1px solid rgba(255,255,255,0.14)',
                background: 'rgba(255,255,255,0.06)',
                color: !parentPath || parentPath === currentPath ? '#64748b' : '#f1f5f9',
                fontSize: 11,
                fontWeight: 700,
                cursor: !parentPath || parentPath === currentPath ? 'default' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
              }}
            >
              <ImpIcon name="chevron-left" size={13} />
              Up
              <span className="simp-gp-badge" style={{ fontSize: 10, opacity: 0.8 }}>
                Y
              </span>
            </button>
            <div
              style={{
                fontFamily: 'monospace',
                fontSize: 12,
                color: '#6ee7b7',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
              title={currentPath}
            >
              {currentPath || '/'}
            </div>
          </div>

          {mediaFileCount > 0 && (
            <span
              style={{
                fontSize: 11,
                padding: '3px 9px',
                borderRadius: 999,
                background: 'rgba(52, 211, 153, 0.16)',
                color: '#6ee7b7',
                fontWeight: 700,
                flexShrink: 0,
              }}
            >
              {mediaFileCount} media file{mediaFileCount === 1 ? '' : 's'} here
            </span>
          )}
        </div>

        {/* Body: Left Roots Column + Right Subfolder List */}
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          {/* Left Quick Places / Drives */}
          <div
            data-folder-col="roots"
            style={{
              width: '30%',
              borderRight: '1px solid rgba(255,255,255,0.08)',
              padding: 12,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              background: 'rgba(255,255,255,0.015)',
            }}
          >
            <div
              style={{
                fontSize: 10,
                fontWeight: 800,
                letterSpacing: '0.08em',
                color: '#94a3b8',
                textTransform: 'uppercase',
                marginBottom: 4,
              }}
            >
              Drives & Places
            </div>
            {roots.map((r) => {
              const normRoot = r.path.replace(/[\\/]+$/, '');
              const active =
                currentPath === r.path ||
                (normRoot !== '' &&
                  (currentPath.startsWith(normRoot + '/') ||
                    currentPath.startsWith(normRoot + '\\')));
              return (
                <button
                  key={r.path}
                  data-focusable="true"
                  data-folder-root="true"
                  data-folder-root-active={active ? 'true' : undefined}
                  onClick={() => loadDirectory(r.path)}
                  style={{
                    textAlign: 'left',
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: active
                      ? '1px solid rgba(52, 211, 153, 0.5)'
                      : '1px solid rgba(255,255,255,0.06)',
                    background: active ? 'rgba(52, 211, 153, 0.14)' : 'rgba(255,255,255,0.03)',
                    color: active ? '#6ee7b7' : '#e2e8f0',
                    fontSize: 12,
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <ImpIcon name="local" size={14} color={active ? '#34d399' : '#94a3b8'} />
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {r.label}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Right Directory Contents */}
          <div
            data-folder-col="dirs"
            style={{
              flex: 1,
              padding: 12,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            {loading ? (
              <div style={{ padding: 24, textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>
                Reading directory… (you can choose Select This Folder now without waiting)
              </div>
            ) : error ? (
              <div style={{ padding: 18, color: '#fda4af', fontSize: 12 }}>{error}</div>
            ) : directories.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', color: '#94a3b8', fontSize: 12 }}>
                No subdirectories inside this folder.
              </div>
            ) : (
              directories.map((dir, idx) => (
                <button
                  key={dir.path}
                  data-focusable="true"
                  data-folder-dir="true"
                  data-default-focus={idx === 0 ? 'true' : undefined}
                  onClick={() => loadDirectory(dir.path)}
                  style={{
                    padding: '9px 12px',
                    borderRadius: 9,
                    border: '1px solid rgba(255,255,255,0.07)',
                    background: 'rgba(255,255,255,0.03)',
                    color: '#f1f5f9',
                    fontSize: 12.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                    <ImpIcon name="folder" size={15} color="#34d399" />
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {dir.name}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    {dir.media_count > 0 && (
                      <span
                        style={{
                          fontSize: 10.5,
                          padding: '2px 7px',
                          borderRadius: 999,
                          background: 'rgba(52, 211, 153, 0.14)',
                          color: '#6ee7b7',
                          fontWeight: 700,
                        }}
                      >
                        {dir.media_count} media
                      </span>
                    )}
                    <span className="simp-gp-badge" style={{ fontSize: 10, opacity: 0.75 }}>
                      A
                    </span>
                    <ImpIcon name="chevron-right" size={14} color="#64748b" />
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Footer Confirm Action */}
        <div
          data-folder-col="footer"
          style={{
            padding: '12px 18px',
            borderTop: '1px solid rgba(255,255,255,0.08)',
            background: 'rgba(0, 0, 0, 0.35)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ fontSize: 12, color: '#94a3b8', minWidth: 0 }}>
            Selected: <strong style={{ color: '#e2e8f0' }}>{suggestedLabel}</strong>
          </div>
          <button
            data-focusable="true"
            data-folder-select="true"
            data-default-focus={directories.length === 0 ? 'true' : undefined}
            disabled={!currentPath}
            onClick={() => {
              if (currentPath) {
                abortPendingListing();
                onSelectFolder(currentPath, suggestedLabel);
                onClose();
              }
            }}
            style={{
              padding: '8px 16px',
              borderRadius: 9,
              border: '1px solid rgba(52, 211, 153, 0.55)',
              background: 'linear-gradient(135deg, rgba(5, 150, 105, 0.42), rgba(52, 211, 153, 0.24))',
              color: '#ecfdf5',
              fontSize: 12.5,
              fontWeight: 800,
              cursor: currentPath ? 'pointer' : 'default',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 7,
            }}
          >
            <ImpIcon name="folder-plus" size={15} color="#34d399" />
            Select This Folder
            <span className="simp-gp-badge" style={{ fontSize: 10.5, opacity: 0.9 }}>
              X
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
