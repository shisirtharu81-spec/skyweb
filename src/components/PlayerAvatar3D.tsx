import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  IdleAnimation,
  RunningAnimation,
  SkinViewer,
  WalkingAnimation,
  WaveAnimation,
} from 'skinview3d';
import {
  Crown,
  Link2,
  Loader2,
  Pause,
  Play,
  RotateCw,
  ShieldCheck,
  User as UserIcon,
  X,
} from 'lucide-react';
import { useStore } from '../context/StoreContext';

export type AvatarAnimationMode = 'idle' | 'walk' | 'run' | 'wave';

export interface PlayerAvatar3DProps {
  username?: string | null;
  uuid?: string | null;
  rank?: string | null;
  verified?: boolean;
  variant?: 'card' | 'compact';
  onLinkClick?: () => void;
  className?: string;
}

const ANIMATION_MODES: { id: AvatarAnimationMode; label: string }[] = [
  { id: 'idle', label: 'Idle' },
  { id: 'walk', label: 'Walk' },
  { id: 'run', label: 'Run' },
  { id: 'wave', label: 'Wave' },
];

/**
 * Generates a lightweight 64x64 classic Steve skin as a local data URL
 * so the 3D viewer always renders reliably offline, on CORS failure,
 * or for Bedrock accounts without Java Edition skins.
 */
function createDefaultSteveDataUrl(): string {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const fillRect = (x: number, y: number, w: number, h: number, color: string) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };

  // Clear transparent canvas
  ctx.clearRect(0, 0, 64, 64);

  // HEAD (8,8 base)
  fillRect(8, 0, 8, 8, '#3b2819'); // Top hair
  fillRect(16, 0, 8, 8, '#9a6d4e'); // Bottom
  fillRect(0, 8, 8, 8, '#b58460'); // Right side
  fillRect(0, 8, 8, 2, '#3b2819');
  fillRect(16, 8, 8, 8, '#b58460'); // Left side
  fillRect(16, 8, 8, 2, '#3b2819');
  fillRect(24, 8, 8, 8, '#3b2819'); // Back hair
  fillRect(24, 13, 8, 3, '#b58460');
  // Face (front)
  fillRect(8, 8, 8, 8, '#c6936f');
  fillRect(8, 8, 8, 2, '#3b2819'); // Fringe
  fillRect(8, 10, 1, 1, '#3b2819');
  fillRect(15, 10, 1, 1, '#3b2819');
  // Eyes
  fillRect(9, 12, 1, 1, '#f8fafc');
  fillRect(10, 12, 1, 1, '#4f46e5');
  fillRect(13, 12, 1, 1, '#4f46e5');
  fillRect(14, 12, 1, 1, '#f8fafc');
  // Nose & mouth
  fillRect(11, 13, 2, 1, '#9e6c4a');
  fillRect(10, 14, 4, 1, '#6f4228');

  // TORSO (teal shirt)
  fillRect(16, 16, 24, 4, '#00a3a8'); // Top/bottom
  fillRect(16, 20, 24, 12, '#008c96');
  fillRect(20, 20, 8, 12, '#00a9b0'); // Front
  fillRect(22, 20, 4, 2, '#c6936f'); // Collar neck
  fillRect(20, 30, 8, 2, '#007882'); // Shirt hem shadow

  // RIGHT ARM (steve 4x12)
  fillRect(40, 16, 16, 4, '#00a9b0');
  fillRect(40, 20, 16, 4, '#0099a3'); // Sleeve
  fillRect(40, 24, 16, 8, '#c6936f'); // Skin
  fillRect(44, 20, 4, 4, '#00a9b0');
  fillRect(44, 24, 4, 8, '#d09b77');

  // LEFT ARM (modern 64x64 layout)
  fillRect(32, 48, 16, 4, '#00a9b0');
  fillRect(32, 52, 16, 4, '#0099a3');
  fillRect(32, 56, 16, 8, '#c6936f');
  fillRect(36, 52, 4, 4, '#00a9b0');
  fillRect(36, 56, 4, 8, '#d09b77');

  // RIGHT LEG (indigo pants + shoes)
  fillRect(0, 16, 16, 4, '#3d3685');
  fillRect(0, 20, 16, 10, '#443c96');
  fillRect(4, 20, 4, 10, '#4c43a8');
  fillRect(0, 30, 16, 2, '#5e5e66');

  // LEFT LEG (modern 64x64 layout)
  fillRect(16, 48, 16, 4, '#3d3685');
  fillRect(16, 52, 16, 10, '#443c96');
  fillRect(20, 52, 4, 10, '#4c43a8');
  fillRect(16, 62, 16, 2, '#5e5e66');

  return canvas.toDataURL('image/png');
}

function createAnimation(mode: AvatarAnimationMode) {
  switch (mode) {
    case 'walk': {
      const anim = new WalkingAnimation();
      anim.speed = 0.72;
      return anim;
    }
    case 'run': {
      const anim = new RunningAnimation();
      anim.speed = 0.9;
      return anim;
    }
    case 'wave': {
      const anim = new WaveAnimation('right');
      anim.speed = 1;
      return anim;
    }
    case 'idle':
    default: {
      const anim = new IdleAnimation();
      anim.speed = 1;
      return anim;
    }
  }
}

function buildSkinCandidates(username: string, uuid?: string | null): string[] {
  const cleaned = username.trim();
  const candidates: string[] = [];

  // Bedrock Floodgate usernames start with '.' (or UUID starts with 00000000-0000-0000)
  const isBedrock =
    cleaned.startsWith('.') ||
    Boolean(uuid && uuid.toLowerCase().startsWith('00000000-0000-0000'));

  if (!isBedrock && cleaned) {
    const encoded = encodeURIComponent(cleaned);
    candidates.push(`https://mc-heads.net/skin/${encoded}`);
    candidates.push(`https://minotar.net/skin/${encoded}`);
  }

  if (!isBedrock && uuid) {
    const compactUuid = uuid.replace(/-/g, '').trim();
    if (/^[a-fA-F0-9]{32}$/.test(compactUuid)) {
      candidates.push(`https://mc-heads.net/skin/${compactUuid}`);
      candidates.push(`https://minotar.net/skin/${compactUuid}`);
    }
  }

  return candidates;
}

/** Pre-loads a cross-origin image so we can handle errors gracefully before handing it to WebGL. */
function probeSkinImage(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timeout = window.setTimeout(() => {
      img.src = '';
      reject(new Error('timeout'));
    }, 5500);
    img.onload = () => {
      window.clearTimeout(timeout);
      if (img.naturalWidth >= 64 && img.naturalHeight >= 32) {
        resolve(url);
      } else {
        reject(new Error('invalid dimensions'));
      }
    };
    img.onerror = () => {
      window.clearTimeout(timeout);
      reject(new Error('load failed'));
    };
    img.src = url;
  });
}

function PlaceholderSilhouette({
  onLinkClick,
  className = '',
}: {
  onLinkClick?: () => void;
  className?: string;
}) {
  return (
    <section
      className={`relative overflow-hidden rounded-2xl border border-violet-400/35 bg-gradient-to-br from-[#10132d]/95 via-[#090b1d]/95 to-[#07151c]/95 p-5 shadow-[0_18px_40px_rgba(0,0,0,0.55),0_0_24px_rgba(139,92,246,0.14)] ${className}`}
    >
      <div
        className="pointer-events-none absolute -top-16 left-1/2 -translate-x-1/2 h-44 w-44 rounded-full bg-violet-500/15 blur-3xl"
        aria-hidden="true"
      />
      <div className="relative flex flex-col items-center text-center gap-4">
        <div className="w-full flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-violet-300">
            <UserIcon className="w-3.5 h-3.5" aria-hidden="true" />
            <span>3D Player Avatar</span>
          </span>
          <span className="px-2 py-0.5 rounded-md border border-white/15 bg-white/5 text-[10px] font-semibold text-slate-300">
            Not Linked
          </span>
        </div>

        {/* Clean blocky Minecraft silhouette */}
        <div className="relative flex items-center justify-center py-4" aria-hidden="true">
          <div className="absolute bottom-2 h-5 w-28 rounded-full bg-violet-500/20 blur-md" />
          <svg
            viewBox="0 0 80 120"
            className="w-28 h-40 drop-shadow-[0_0_24px_rgba(139,92,246,0.28)]"
          >
            <defs>
              <linearGradient id="volexSilhouette" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#6d28d9" stopOpacity="0.65" />
                <stop offset="100%" stopColor="#10b981" stopOpacity="0.28" />
              </linearGradient>
            </defs>
            {/* Head */}
            <rect x="24" y="6" width="32" height="32" rx="3" fill="url(#volexSilhouette)" stroke="#a78bfa" strokeOpacity="0.5" strokeWidth="1.5" />
            {/* Torso */}
            <rect x="24" y="40" width="32" height="40" rx="2" fill="url(#volexSilhouette)" stroke="#a78bfa" strokeOpacity="0.4" strokeWidth="1.5" />
            {/* Left arm */}
            <rect x="8" y="40" width="14" height="38" rx="2" fill="url(#volexSilhouette)" stroke="#a78bfa" strokeOpacity="0.35" strokeWidth="1.5" />
            {/* Right arm */}
            <rect x="58" y="40" width="14" height="38" rx="2" fill="url(#volexSilhouette)" stroke="#a78bfa" strokeOpacity="0.35" strokeWidth="1.5" />
            {/* Left leg */}
            <rect x="24" y="82" width="15" height="32" rx="2" fill="url(#volexSilhouette)" stroke="#34d399" strokeOpacity="0.35" strokeWidth="1.5" />
            {/* Right leg */}
            <rect x="41" y="82" width="15" height="32" rx="2" fill="url(#volexSilhouette)" stroke="#34d399" strokeOpacity="0.35" strokeWidth="1.5" />
            {/* Subtle question emblem */}
            <text
              x="40"
              y="28"
              textAnchor="middle"
              fill="#e2e8f0"
              fillOpacity="0.7"
              fontSize="18"
              fontWeight="bold"
              fontFamily="monospace"
            >
              ?
            </text>
          </svg>
        </div>

        <div className="space-y-1 max-w-xs">
          <h3 className="font-display text-base font-bold text-white">
            Link Your Minecraft Skin
          </h3>
          <p className="text-xs text-slate-400 leading-relaxed">
            Connect your Java or Bedrock username to preview and spin your real 3D character right here.
          </p>
        </div>

        {onLinkClick ? (
          <button
            type="button"
            onClick={onLinkClick}
            className="volex-glow-btn w-full sm:w-auto px-5 py-2.5 rounded-xl text-xs font-bold text-white inline-flex items-center justify-center gap-2 cursor-pointer"
          >
            <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Link Minecraft Account</span>
          </button>
        ) : (
          <Link
            to="/dashboard#minecraft-link-card"
            className="volex-glow-btn w-full sm:w-auto px-5 py-2.5 rounded-xl text-xs font-bold text-white inline-flex items-center justify-center gap-2"
          >
            <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Link Minecraft Account</span>
          </Link>
        )}
      </div>
    </section>
  );
}

export function PlayerAvatar3D({
  username: propUsername,
  uuid: propUuid,
  rank: propRank,
  verified = false,
  variant = 'card',
  onLinkClick,
  className = '',
}: PlayerAvatar3DProps) {
  const { user, userProfile, isAdmin, orders, playerServerStats } = useStore();

  const effectiveUsername = (propUsername ?? userProfile?.minecraftUsername ?? '').trim();
  const effectiveUuid = propUuid ?? null;

  const effectiveRank = useMemo(() => {
    if (propRank) return propRank;
    if (playerServerStats?.currentRank) return playerServerStats.currentRank;
    if (isAdmin) return 'Admin';
    const rankOrder = orders.find(
      (o) =>
        (o.status === 'Delivered' || o.status === 'Approved') &&
        /rank|vip|mvp|legend|mythic|owner|hero|titan|king/i.test(o.productName)
    );
    if (rankOrder) return rankOrder.productName;
    return 'Member';
  }, [propRank, playerServerStats?.currentRank, isAdmin, orders]);

  const [animMode, setAnimMode] = useState<AvatarAnimationMode>('idle');
  const [autoRotate, setAutoRotate] = useState(true);
  const [loadingSkin, setLoadingSkin] = useState(true);
  const [usingFallbackSkin, setUsingFallbackSkin] = useState(false);
  const [webglError, setWebglError] = useState(false);
  const [compactDismissed, setCompactDismissed] = useState(false);

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewerRef = useRef<SkinViewer | null>(null);

  const isCompact = variant === 'compact';

  // Visibility guard: must be signed in; if unlinked, card variant shows placeholder, compact hides
  const shouldShowViewer = Boolean(user && effectiveUsername);

  // Initialize SkinViewer and attach ResizeObserver
  useEffect(() => {
    if (!shouldShowViewer || (isCompact && compactDismissed)) return;
    const canvas = canvasRef.current;
    const container = wrapperRef.current;
    if (!canvas || !container) return;

    let disposed = false;
    let viewer: SkinViewer | null = null;

    const getSize = () => {
      const rect = container.getBoundingClientRect();
      return {
        width: Math.max(Math.round(rect.width), isCompact ? 76 : 220),
        height: Math.max(Math.round(rect.height), isCompact ? 92 : 280),
      };
    };

    try {
      const { width, height } = getSize();
      const defaultSkin = createDefaultSteveDataUrl();

      viewer = new SkinViewer({
        canvas,
        width,
        height,
        skin: defaultSkin || undefined,
        zoom: isCompact ? 0.88 : 0.78,
        fov: 45,
        enableControls: !isCompact,
        animation: createAnimation(isCompact ? 'idle' : animMode),
      });

      viewer.autoRotate = autoRotate;
      viewer.autoRotateSpeed = 0.5;
      viewer.controls.enablePan = false;
      viewer.controls.enableDamping = true;
      viewer.controls.dampingFactor = 0.08;
      viewer.controls.minDistance = 24;
      viewer.controls.maxDistance = 82;
      viewer.globalLight.intensity = 1.65;
      viewer.cameraLight.intensity = 0.85;

      viewerRef.current = viewer;
      setWebglError(false);

      // Load real skin texture asynchronously with graceful fallback
      setLoadingSkin(true);
      setUsingFallbackSkin(false);
      const candidates = buildSkinCandidates(effectiveUsername, effectiveUuid);

      const loadBestSkin = async () => {
        for (const url of candidates) {
          try {
            const validUrl = await probeSkinImage(url);
            if (disposed || !viewer) return;
            await viewer.loadSkin(validUrl, { model: 'auto-detect' });
            if (!disposed) {
              setUsingFallbackSkin(false);
              setLoadingSkin(false);
            }
            return;
          } catch {
            // Try next candidate
          }
        }
        // Fallback to built-in default Steve texture
        if (!disposed && viewer) {
          if (defaultSkin) {
            await viewer.loadSkin(defaultSkin, { model: 'default' });
          }
          setUsingFallbackSkin(true);
          setLoadingSkin(false);
        }
      };

      void loadBestSkin();

      const resizeObserver = new ResizeObserver(() => {
        if (disposed || !viewer) return;
        const next = getSize();
        viewer.setSize(next.width, next.height);
      });
      resizeObserver.observe(container);

      return () => {
        disposed = true;
        resizeObserver.disconnect();
        if (viewerRef.current === viewer) {
          viewerRef.current = null;
        }
        viewer?.dispose();
      };
    } catch {
      setWebglError(true);
      setLoadingSkin(false);
      return () => {
        disposed = true;
        viewer?.dispose();
      };
    }
    // Intentionally re-init viewer when player identity, mode variant, or dismissal changes
    // Animation/autoRotate updates are applied live via dedicated effects below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldShowViewer, effectiveUsername, effectiveUuid, isCompact, compactDismissed]);

  // Live animation mode updates without recreating WebGL context
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || isCompact) return;
    viewer.animation = createAnimation(animMode);
  }, [animMode, isCompact]);

  // Live auto-rotate toggle without recreating WebGL context
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    viewer.autoRotate = autoRotate;
    viewer.autoRotateSpeed = 0.5;
  }, [autoRotate]);

  // Not signed in: never render anything
  if (!user) return null;

  // Signed in without linked Minecraft username
  if (!effectiveUsername) {
    if (isCompact) return null;
    return <PlaceholderSilhouette onLinkClick={onLinkClick} className={className} />;
  }

  // Compact floating avatar badge (only when signed in + linked)
  if (isCompact) {
    if (compactDismissed) return null;
    const headFallbackUrl = `https://mc-heads.net/avatar/${encodeURIComponent(effectiveUsername)}/64`;
    return (
      <div
        className={`fixed bottom-4 right-4 z-[38] flex flex-col items-end pointer-events-none select-none ${className}`}
      >
        <div className="pointer-events-auto relative group rounded-2xl border border-emerald-400/45 bg-gradient-to-br from-[#121430]/92 via-[#090c1e]/94 to-[#08191e]/92 p-1.5 shadow-[0_14px_34px_rgba(0,0,0,0.65),0_0_24px_rgba(16,185,129,0.22)] backdrop-blur-xl hover:border-emerald-300/75 transition">
          <button
            type="button"
            onClick={() => setCompactDismissed(true)}
            aria-label="Hide 3D character preview"
            title="Hide preview"
            className="absolute -top-2 -left-2 z-20 inline-flex h-5 w-5 items-center justify-center rounded-full border border-white/20 bg-[#0d1026] text-slate-300 hover:bg-rose-500/80 hover:text-white hover:border-rose-300/60 transition cursor-pointer"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
          <Link
            to="/dashboard"
            aria-label={`View ${effectiveUsername}'s 3D avatar on dashboard`}
            className="flex flex-col items-center gap-1"
          >
            <div
              ref={wrapperRef}
              className="relative w-[78px] h-[94px] rounded-xl overflow-hidden bg-[radial-gradient(ellipse_at_bottom,rgba(16,185,129,0.22),rgba(124,58,237,0.12)_55%,transparent)]"
            >
              {webglError ? (
                <img
                  src={headFallbackUrl}
                  alt={effectiveUsername}
                  className="w-12 h-12 rounded-lg m-auto absolute inset-0 border border-emerald-400/40"
                />
              ) : (
                <canvas
                  ref={canvasRef}
                  className="block w-full h-full"
                  aria-label={`3D Minecraft skin for ${effectiveUsername}`}
                />
              )}
              {loadingSkin && !webglError && (
                <div className="absolute inset-0 flex items-center justify-center bg-[#070918]/40">
                  <Loader2 className="h-4 w-4 text-emerald-300 animate-spin" />
                </div>
              )}
            </div>
            <span className="max-w-[82px] truncate px-1 text-[10px] font-bold text-emerald-200 tracking-wide">
              {effectiveUsername}
            </span>
          </Link>
        </div>
      </div>
    );
  }

  // Prominent Dashboard Profile Card
  const headFallbackUrl = `https://mc-heads.net/body/${encodeURIComponent(effectiveUsername)}/180`;

  return (
    <section
      className={`relative overflow-hidden rounded-2xl border border-violet-400/40 bg-gradient-to-br from-[#12132e]/95 via-[#090c1e]/96 to-[#07161e]/95 p-5 shadow-[0_20px_48px_rgba(0,0,0,0.65),0_0_28px_rgba(139,92,246,0.18),inset_0_1px_0_rgba(255,255,255,0.06)] ${className}`}
    >
      {/* Subtle purple + emerald ambient glow */}
      <div
        className="pointer-events-none absolute -top-12 -left-10 h-44 w-44 rounded-full bg-violet-600/20 blur-3xl"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute -bottom-14 -right-8 h-44 w-44 rounded-full bg-emerald-500/18 blur-3xl"
        aria-hidden="true"
      />

      <div className="relative flex flex-col gap-4">
        {/* Card Header */}
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex items-center gap-2 min-w-0">
            <span className="inline-flex h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
            <h2 className="font-display text-sm sm:text-base font-bold text-white truncate">
              3D Minecraft Avatar
            </h2>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setAutoRotate((prev) => !prev)}
              aria-label={autoRotate ? 'Pause auto-rotate' : 'Resume auto-rotate'}
              title={autoRotate ? 'Pause rotation' : 'Resume rotation'}
              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[10px] font-semibold transition cursor-pointer ${
                autoRotate
                  ? 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200'
                  : 'border-white/15 bg-white/5 text-slate-300 hover:text-white'
              }`}
            >
              {autoRotate ? (
                <Pause className="w-3 h-3" aria-hidden="true" />
              ) : (
                <Play className="w-3 h-3" aria-hidden="true" />
              )}
              <RotateCw className={`w-3 h-3 ${autoRotate ? 'animate-spin' : ''}`} style={{ animationDuration: '6s' }} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* 3D WebGL Canvas Stage */}
        <div
          ref={wrapperRef}
          className="relative w-full h-[270px] sm:h-[300px] rounded-xl border border-white/10 bg-[radial-gradient(ellipse_at_bottom,rgba(16,185,129,0.22)_0%,rgba(124,58,237,0.16)_42%,rgba(5,7,20,0.85)_100%)] overflow-hidden"
        >
          {/* Subtle floor halo */}
          <div
            className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 h-6 w-36 rounded-full bg-emerald-400/25 blur-lg"
            aria-hidden="true"
          />

          {webglError ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center">
              <img
                src={headFallbackUrl}
                alt={effectiveUsername}
                referrerPolicy="no-referrer"
                className="h-44 object-contain drop-shadow-[0_0_20px_rgba(16,185,129,0.35)]"
              />
              <span className="text-[11px] text-slate-400">
                3D WebGL unavailable in this browser
              </span>
            </div>
          ) : (
            <canvas
              ref={canvasRef}
              className="block w-full h-full cursor-grab active:cursor-grabbing"
              aria-label={`Interactive 3D Minecraft character for ${effectiveUsername}`}
            />
          )}

          {loadingSkin && !webglError && (
            <div className="pointer-events-none absolute top-2.5 right-2.5 inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#070918]/80 px-2.5 py-1 text-[10px] font-semibold text-emerald-200 backdrop-blur">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              <span>Loading skin...</span>
            </div>
          )}

          {!loadingSkin && usingFallbackSkin && !webglError && (
            <div className="pointer-events-none absolute top-2.5 right-2.5 rounded-lg border border-amber-400/35 bg-[#070918]/80 px-2 py-0.5 text-[10px] font-medium text-amber-200 backdrop-blur">
              Default Steve skin
            </div>
          )}

          {!webglError && (
            <div className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-white/10 bg-black/40 px-2.5 py-0.5 text-[10px] text-slate-300 backdrop-blur">
              Drag to spin · Scroll to zoom
            </div>
          )}
        </div>

        {/* Animation Mode Toggle */}
        <div
          role="group"
          aria-label="Character animation mode"
          className="grid grid-cols-4 gap-1 rounded-xl border border-white/10 bg-black/35 p-1"
        >
          {ANIMATION_MODES.map((mode) => {
            const active = animMode === mode.id;
            return (
              <button
                key={mode.id}
                type="button"
                onClick={() => setAnimMode(mode.id)}
                aria-pressed={active}
                className={`rounded-lg py-1.5 text-[11px] font-bold tracking-wide transition cursor-pointer ${
                  active
                    ? 'border border-emerald-400/55 bg-gradient-to-r from-violet-600/45 to-emerald-500/35 text-white shadow-[0_0_12px_rgba(16,185,129,0.28)]'
                    : 'border border-transparent text-slate-400 hover:bg-white/5 hover:text-slate-200'
                }`}
              >
                {mode.label}
              </button>
            );
          })}
        </div>

        {/* Player Identity & Rank Badge */}
        <div className="flex items-center justify-between gap-3 rounded-xl border border-violet-400/25 bg-[#070918]/85 px-3.5 py-2.5 shadow-[inset_0_0_20px_rgba(124,58,237,0.08)]">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-display text-sm sm:text-base font-extrabold text-white truncate">
                {effectiveUsername}
              </span>
              {verified && (
                <ShieldCheck
                  className="w-4 h-4 text-emerald-400 shrink-0"
                  aria-label="Verified via StoreBridge"
                />
              )}
            </div>
            {effectiveUuid && (
              <p className="text-[10px] font-mono-nums text-slate-400 truncate">
                {effectiveUuid}
              </p>
            )}
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-400/40 bg-gradient-to-r from-violet-600/30 to-emerald-500/25 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-amber-200 shadow-[0_0_14px_rgba(16,185,129,0.2)]">
            <Crown className="w-3 h-3 text-amber-300" aria-hidden="true" />
            <span>{effectiveRank}</span>
          </span>
        </div>
      </div>
    </section>
  );
}
