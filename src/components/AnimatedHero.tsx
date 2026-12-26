import { useState } from 'react';
import { motion } from 'motion/react';
import { ArrowRight, Check, Copy } from 'lucide-react';
import type { MinecraftServerStatus, SiteConfig, WebsiteEditorConfig } from '../types/store';

export function AnimatedHero({
  siteConfig,
  websiteConfig,
  serverStatus,
}: {
  siteConfig: SiteConfig;
  websiteConfig?: WebsiteEditorConfig;
  serverStatus: MinecraftServerStatus | null;
}) {
  const [copied, setCopied] = useState(false);

  const heroEyebrow = websiteConfig?.heroEyebrow ?? siteConfig.heroEyebrow;
  const heroTitle = websiteConfig?.heroTitle ?? siteConfig.heroTitle;
  const heroSubtitle = websiteConfig?.heroSubtitle ?? siteConfig.heroSubtitle;
  const heroDescription = websiteConfig?.heroDescription ?? siteConfig.heroDescription;
  const heroCtaText = websiteConfig?.heroCtaText ?? siteConfig.heroCtaText;
  const heroCtaUrl = websiteConfig?.heroCtaUrl || '#featured-store';
  const heroBg =
    websiteConfig?.heroImageUrl ||
    websiteConfig?.backgrounds?.heroBgUrl ||
    siteConfig.heroImageUrl;
  const heroCharacterUrl = websiteConfig?.heroCharacterUrl || '';
  const animationsEnabled = websiteConfig?.theme?.animationsEnabled !== false;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(siteConfig.serverIp);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <section
      aria-label="VOLEXMC Hero Banner"
      className="relative h-full rounded-2xl overflow-hidden border border-violet-500/40 shadow-[0_20px_50px_-16px_rgba(124,58,237,0.45)] min-h-[340px] sm:min-h-[390px] lg:min-h-[430px] flex items-center"
    >
      {/* Fantasy Castle & Sky Islands Backdrop */}
      <img
        src={heroBg}
        alt="VOLEXMC Floating Islands, Castle, Portal, and Dragon"
        referrerPolicy="no-referrer"
        className="absolute inset-0 w-full h-full object-cover object-center"
      />

      {/* Atmospheric Dark-Purple Scrim for Clear Text Contrast */}
      <div
        className="absolute inset-0 bg-gradient-to-r from-[#050512]/94 via-[#08071b]/76 to-[#0c0820]/30"
        aria-hidden="true"
      />

      {/* Optional Custom Hero Character Artwork (only if configured in Website Editor) */}
      {heroCharacterUrl && (
        <div className="hidden sm:block absolute right-6 md:right-10 bottom-0 h-[86%] max-w-[230px] pointer-events-none z-10">
          <img
            src={heroCharacterUrl}
            alt="VOLEXMC Royal Character"
            referrerPolicy="no-referrer"
            className="h-full w-auto object-contain drop-shadow-[0_12px_28px_rgba(0,0,0,0.8)]"
          />
        </div>
      )}

      {/* Hero Typography & Actions */}
      <div className="relative z-10 w-full px-6 py-8 sm:px-10 sm:py-10 lg:px-12 lg:py-12 max-w-2xl flex flex-col items-start gap-4">
        <motion.div
          initial={animationsEnabled ? { opacity: 0, y: 10 } : false}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3 }}
          className="inline-flex items-center px-3 py-1 rounded-md bg-[#090b1f]/80 border border-violet-400/35 text-[11px] font-bold tracking-[0.22em] text-violet-200 uppercase"
        >
          {heroEyebrow}
        </motion.div>

        <motion.h1
          initial={animationsEnabled ? { opacity: 0, y: 14 } : false}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.38, delay: 0.06 }}
          className="font-display text-4xl sm:text-5xl lg:text-6xl font-extrabold tracking-tight leading-[1.08] text-white"
        >
          {heroTitle}
        </motion.h1>

        <motion.p
          initial={animationsEnabled ? { opacity: 0, y: 12 } : false}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.38, delay: 0.12 }}
          className="font-display text-xs sm:text-sm lg:text-base font-bold tracking-wider text-amber-300 uppercase"
        >
          {heroSubtitle}
        </motion.p>

        <motion.p
          initial={animationsEnabled ? { opacity: 0, y: 10 } : false}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.38, delay: 0.18 }}
          className="text-sm sm:text-base text-slate-200/95 max-w-lg leading-relaxed"
        >
          {heroDescription}
        </motion.p>

        <motion.div
          initial={animationsEnabled ? { opacity: 0, y: 10 } : false}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.38, delay: 0.24 }}
          className="pt-2 flex flex-wrap items-center gap-3 w-full"
        >
          <a
            href={heroCtaUrl}
            className="volex-glow-btn inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl text-sm font-bold tracking-wider text-white whitespace-nowrap"
          >
            <span>{heroCtaText}</span>
            <ArrowRight className="w-4 h-4 shrink-0" aria-hidden="true" />
          </a>

          <button
            type="button"
            onClick={handleCopy}
            className="px-4 py-3 rounded-xl bg-[#090b1f]/88 hover:bg-[#141738] border border-violet-400/35 text-xs font-semibold text-slate-200 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            title="Click to copy server IP"
          >
            <span className="font-mono-nums text-cyan-300">{siteConfig.serverIp}</span>
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-violet-300 shrink-0" aria-hidden="true" />
            )}
          </button>

          <span className="text-xs font-mono-nums text-slate-200 bg-[#090b1f]/82 border border-white/15 px-3.5 py-3 rounded-xl whitespace-nowrap">
            {serverStatus?.online
              ? `${serverStatus.players.online} Online · v${serverStatus.version || siteConfig.minecraftVersion}`
              : `Java ${siteConfig.minecraftVersion}`}
          </span>
        </motion.div>
      </div>
    </section>
  );
}

