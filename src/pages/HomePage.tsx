import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'motion/react';
import {
  ArrowRight,
  Check,
  Copy,
  CreditCard,
  Headphones,
  LifeBuoy,
  Lock,
  Megaphone,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Tag,
  Zap,
} from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { AnimatedHero } from '../components/AnimatedHero';
import { CategoryIcon } from '../components/CategoryIcon';
import { ProductCard } from '../components/ProductCard';
import { DISCORD_GIFT_URL } from '../data/seedData';
import type { PageSectionItem, WebsiteEditorConfig } from '../types/store';
import {
  filterStoreProducts,
  getEnabledPaymentMethods,
} from '../utils/storeLogic';

export function HomePage({
  websiteOverride,
  previewViewport,
}: {
  websiteOverride?: WebsiteEditorConfig;
  previewViewport?: 'desktop' | 'tablet' | 'mobile';
} = {}) {
  const {
    siteConfig,
    publishedWebsite,
    categories,
    products,
    paymentMethods,
    serverStatus,
    statusLoading,
    refreshServerStatus,
    openCheckout,
  } = useStore();

  const website = websiteOverride || publishedWebsite;
  const [activeCategory, setActiveCategory] = useState<string>('featured');
  const [copiedIp, setCopiedIp] = useState(false);

  const activeCategories = useMemo(
    () => categories.filter((c) => c.active).sort((a, b) => a.sortOrder - b.sortOrder),
    [categories]
  );

  const displayedProducts = useMemo(() => {
    if (activeCategory === 'featured') {
      return filterStoreProducts(products, { featuredOnly: true }).slice(0, 4);
    }
    return filterStoreProducts(products, { category: activeCategory });
  }, [products, activeCategory]);

  const enabledMethods = useMemo(
    () => getEnabledPaymentMethods(paymentMethods),
    [paymentMethods]
  );

  const orderedSections = useMemo(
    () =>
      [...website.sections]
        .filter((s) => s.visible)
        .sort((a, b) => a.order - b.order),
    [website.sections]
  );

  const heroSectionVisible = orderedSections.some((s) => s.type === 'hero');
  const featuredSection = orderedSections.find((s) => s.type === 'featured-products');
  const guaranteesSection = orderedSections.find((s) => s.type === 'guarantees');
  const extraSections = orderedSections.filter(
    (s) => s.type === 'custom-banner' || s.type === 'community'
  );

  const handleCopyIp = async () => {
    try {
      await navigator.clipboard.writeText(siteConfig.serverIp);
      setCopiedIp(true);
      setTimeout(() => setCopiedIp(false), 1800);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const renderExtraSection = (sec: PageSectionItem) => (
    <section
      key={sec.id}
      aria-label={sec.title}
      className="volex-panel rounded-2xl p-6 sm:p-8 relative overflow-hidden"
      style={
        sec.backgroundUrl
          ? {
              backgroundImage: `linear-gradient(90deg, rgba(6,7,20,0.92), rgba(14,10,36,0.8)), url(${sec.backgroundUrl})`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
            }
          : undefined
      }
    >
      <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1.5 max-w-2xl">
          {sec.subtitle && (
            <div className="text-xs font-bold uppercase tracking-wider text-violet-300">
              {sec.subtitle}
            </div>
          )}
          <h2 className="font-display text-xl sm:text-2xl font-extrabold text-white">
            {sec.title}
          </h2>
          {sec.body && <p className="text-sm text-slate-200 leading-relaxed">{sec.body}</p>}
        </div>
        {sec.ctaText && (
          <a
            href={sec.ctaUrl || '/store'}
            className="volex-glow-btn px-5 py-2.5 rounded-xl text-xs font-bold text-white inline-flex items-center gap-1.5 shrink-0 self-start md:self-auto"
          >
            <span>{sec.ctaText}</span>
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </a>
        )}
      </div>
    </section>
  );

  const renderGuarantees = () => (
    <section
      key="guarantees"
      aria-label="Store Guarantees and Support"
      className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch"
    >
      <div className="lg:col-span-9 volex-panel rounded-2xl p-4 sm:p-5 grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-violet-600/20 border border-violet-500/35 flex items-center justify-center shrink-0">
            <Zap className="w-5 h-5 text-violet-300" aria-hidden="true" />
          </div>
          <div>
            <div className="font-display text-sm font-bold text-white">Fast Delivery</div>
            <div className="text-xs text-slate-400">Quick in-game fulfillment</div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-cyan-500/15 border border-cyan-400/35 flex items-center justify-center shrink-0">
            <Lock className="w-5 h-5 text-cyan-300" aria-hidden="true" />
          </div>
          <div>
            <div className="font-display text-sm font-bold text-white">Safe &amp; Secure</div>
            <div className="text-xs text-slate-400">Protected checkout checks</div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-pink-500/15 border border-pink-400/35 flex items-center justify-center shrink-0">
            <Headphones className="w-5 h-5 text-pink-300" aria-hidden="true" />
          </div>
          <div>
            <div className="font-display text-sm font-bold text-white">24/7 Support</div>
            <div className="text-xs text-slate-400">Dedicated staff team</div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-400/35 flex items-center justify-center shrink-0">
            <Tag className="w-5 h-5 text-amber-300" aria-hidden="true" />
          </div>
          <div>
            <div className="font-display text-sm font-bold text-white">Best Prices</div>
            <div className="text-xs text-slate-400">Transparent INR rates</div>
          </div>
        </div>
      </div>

      <div className="lg:col-span-3 volex-panel rounded-2xl p-4 sm:p-5 flex items-center justify-between gap-3 border-violet-500/40">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-violet-600/25 border border-violet-400/50 flex items-center justify-center shrink-0">
            <LifeBuoy className="w-5 h-5 text-violet-200" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="font-display text-sm font-bold text-white">Need Help?</div>
            <div className="text-xs text-slate-300 truncate">Order or payment questions</div>
          </div>
        </div>
        <Link
          to="/support"
          className="volex-glow-btn px-4 py-2 rounded-xl text-xs font-bold text-white whitespace-nowrap shrink-0"
        >
          Support
        </Link>
      </div>
    </section>
  );

  const guaranteesBeforeStore =
    guaranteesSection &&
    orderedSections.findIndex((s) => s.id === guaranteesSection.id) <
      orderedSections.findIndex((s) => s.type === 'hero' || s.type === 'featured-products');

  const isMobilePreview = previewViewport === 'mobile';
  const isTabletPreview = previewViewport === 'tablet';

  const topGridClass = isMobilePreview
    ? 'grid grid-cols-1 gap-5'
    : isTabletPreview
      ? 'grid grid-cols-1 md:grid-cols-2 gap-5 items-stretch'
      : 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-[236px_minmax(0,1fr)_272px] gap-5 lg:gap-6 items-stretch';

  const productGridClass = isMobilePreview
    ? 'grid grid-cols-1 gap-5'
    : isTabletPreview
      ? 'grid grid-cols-1 sm:grid-cols-2 gap-5'
      : 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5 lg:gap-6';

  return (
    <main className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-12 space-y-8">
      {/* Optional Promotional Banner */}
      {website.promoBannerEnabled && website.promoBannerText && (
        <div className="volex-panel rounded-2xl px-5 py-3.5 border-amber-400/40 bg-gradient-to-r from-violet-950/80 via-fuchsia-950/60 to-amber-950/40 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs sm:text-sm font-semibold text-amber-200">
            <Megaphone className="w-4 h-4 text-amber-300 shrink-0" aria-hidden="true" />
            <span>{website.promoBannerText}</span>
          </div>
          <Link
            to="/store"
            className="text-xs font-bold text-white bg-white/10 hover:bg-white/20 px-3 py-1.5 rounded-lg whitespace-nowrap"
          >
            Shop Now →
          </Link>
        </div>
      )}

      {guaranteesBeforeStore && renderGuarantees()}

      {/* 3-Column Store Showcase Row: Categories | Hero | Server Info & Payments */}
      <div className={topGridClass}>
        {/* LEFT SIDEBAR: Store Categories */}
        <motion.aside
          initial={website.theme.animationsEnabled ? { opacity: 0, x: -10 } : false}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.3 }}
          className={
            isMobilePreview
              ? 'order-2'
              : isTabletPreview
                ? 'order-2 h-full'
                : 'order-2 lg:order-1 h-full'
          }
        >
          <section
            aria-label="Store Categories"
            className="volex-panel rounded-2xl p-4 h-full flex flex-col gap-3"
          >
            <div className="flex items-center justify-between px-1 pb-2.5 border-b border-violet-500/20">
              <h2 className="font-display text-xs font-bold tracking-wider uppercase text-violet-200">
                Store Categories
              </h2>
              {activeCategory !== 'featured' && (
                <button
                  type="button"
                  onClick={() => setActiveCategory('featured')}
                  className="text-[11px] font-medium text-violet-300 hover:text-white cursor-pointer whitespace-nowrap"
                >
                  Reset
                </button>
              )}
            </div>

            <div
              className={`grid ${
                isMobilePreview
                  ? 'grid-cols-2 gap-2'
                  : isTabletPreview
                    ? 'grid-cols-2 gap-2'
                    : 'grid-cols-2 sm:grid-cols-4 md:grid-cols-2 lg:grid-cols-1 gap-1.5 flex-1 content-start'
              }`}
            >
              {activeCategories.map((cat) => {
                const isSelected =
                  activeCategory.toLowerCase() === cat.name.toLowerCase();
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => {
                      const next = isSelected ? 'featured' : cat.name;
                      setActiveCategory(next);
                      if (!isSelected) {
                        document
                          .getElementById('featured-store')
                          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                      }
                    }}
                    className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-gradient-to-r from-violet-600/85 to-purple-700/85 text-white border border-violet-400/60 shadow-[0_0_16px_rgba(139,92,246,0.38)]'
                        : 'bg-[#090c1e]/75 text-slate-300 border border-transparent hover:border-violet-500/35 hover:bg-violet-600/15 hover:text-white'
                    }`}
                  >
                    <CategoryIcon
                      icon={cat.icon}
                      className={`w-4 h-4 shrink-0 ${
                        isSelected ? 'text-amber-300' : 'text-violet-400'
                      }`}
                    />
                    <span className="truncate">{cat.name}</span>
                  </button>
                );
              })}
            </div>
          </section>
        </motion.aside>

        {/* CENTER COLUMN: Wide Balanced Hero */}
        {heroSectionVisible && (
          <div
            className={
              isMobilePreview
                ? 'order-1 min-w-0'
                : isTabletPreview
                  ? 'order-1 md:col-span-2 min-w-0'
                  : 'order-1 md:col-span-2 lg:col-span-1 lg:order-2 min-w-0 h-full'
            }
          >
            <AnimatedHero
              siteConfig={siteConfig}
              websiteConfig={website}
              serverStatus={serverStatus}
            />
          </div>
        )}

        {/* RIGHT SIDEBAR: Server Information + Payment Methods */}
        <aside
          className={
            isMobilePreview
              ? 'order-3 flex flex-col gap-4'
              : isTabletPreview
                ? 'order-3 flex flex-col gap-4 h-full'
                : 'order-3 flex flex-col gap-4 h-full'
          }
        >
          {/* Server Information Panel */}
          <section
            aria-label="Server Information"
            className="volex-panel rounded-2xl p-4 space-y-3"
          >
            <div className="flex items-center justify-between pb-2.5 border-b border-violet-500/20">
              <div className="flex items-center gap-2 min-w-0">
                <Server className="w-4 h-4 text-violet-400 shrink-0" aria-hidden="true" />
                <h2 className="font-display text-xs font-bold tracking-wider uppercase text-violet-200 truncate">
                  Server Information
                </h2>
              </div>
              <button
                type="button"
                onClick={() => void refreshServerStatus()}
                aria-label="Refresh server status"
                className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer shrink-0 transition-colors"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${statusLoading ? 'animate-spin text-violet-400' : ''}`}
                />
              </button>
            </div>

            <div className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-[#070918] border border-white/10">
                <span className="text-slate-400 whitespace-nowrap">Players Online</span>
                <span
                  className={`font-mono-nums font-bold whitespace-nowrap ${
                    serverStatus?.online ? 'text-emerald-300' : 'text-slate-300'
                  }`}
                >
                  {statusLoading && !serverStatus
                    ? 'Checking...'
                    : serverStatus?.online
                      ? `${serverStatus.players.online} / ${serverStatus.players.max}`
                      : '0 / 0 (Offline)'}
                </span>
              </div>

              <div className="px-3 py-2.5 rounded-xl bg-[#070918] border border-white/10 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">Server IP</span>
                  <button
                    type="button"
                    onClick={handleCopyIp}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-violet-300 hover:text-white cursor-pointer whitespace-nowrap"
                  >
                    {copiedIp ? (
                      <>
                        <Check className="w-3 h-3 text-emerald-400" />
                        <span className="text-emerald-300">Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>Copy IP</span>
                      </>
                    )}
                  </button>
                </div>
                <div className="font-mono-nums text-xs font-semibold text-cyan-300 truncate">
                  {siteConfig.serverIp}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-[#070918] border border-white/10">
                <span className="text-slate-400 whitespace-nowrap">Version</span>
                <span className="font-mono-nums font-semibold text-white whitespace-nowrap">
                  {serverStatus?.version || siteConfig.minecraftVersion}
                </span>
              </div>

              <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-emerald-200">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
                <span className="font-semibold truncate">Verified &amp; Trusted Store</span>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-0.5">
                <Link
                  to="/staff"
                  className="text-center py-2 rounded-xl bg-white/5 hover:bg-violet-600/20 border border-white/10 text-slate-200 font-medium transition-colors"
                >
                  Staff Team
                </Link>
                <Link
                  to="/rules"
                  className="text-center py-2 rounded-xl bg-white/5 hover:bg-violet-600/20 border border-white/10 text-slate-200 font-medium transition-colors"
                >
                  Rules
                </Link>
              </div>
            </div>
          </section>

          {/* Payment Methods Panel */}
          <section
            aria-label="Supported Payment Methods"
            className="volex-panel rounded-2xl p-4 flex-1 flex flex-col justify-between gap-3"
          >
            <div className="space-y-3">
              <div className="flex items-center gap-2 pb-2.5 border-b border-violet-500/20">
                <CreditCard className="w-4 h-4 text-violet-400 shrink-0" aria-hidden="true" />
                <h2 className="font-display text-xs font-bold tracking-wider uppercase text-violet-200">
                  Payment Methods
                </h2>
              </div>

              {enabledMethods.length === 0 ? (
                <p className="text-xs text-slate-400">
                  No payment gateways currently enabled.
                </p>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {enabledMethods.map((method) => {
                    const badgeTone: Record<string, string> = {
                      esewa: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
                      khalti: 'bg-violet-500/20 text-violet-300 border-violet-500/40',
                      paypal: 'bg-blue-500/20 text-blue-300 border-blue-500/40',
                      visa: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
                      mastercard: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
                    };
                    const tone =
                      badgeTone[method.id.toLowerCase()] ||
                      'bg-violet-500/20 text-violet-300 border-violet-500/40';
                    return (
                      <div
                        key={method.id}
                        className="px-2.5 py-2 rounded-xl bg-[#070918] border border-violet-500/25 flex items-center gap-2 text-xs font-bold text-slate-100 min-w-0"
                      >
                        <span
                          className={`w-6 h-6 rounded-lg border text-[11px] font-extrabold flex items-center justify-center shrink-0 ${tone}`}
                          aria-hidden="true"
                        >
                          {method.name.slice(0, 1).toUpperCase()}
                        </span>
                        <span className="truncate">{method.name}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <p className="text-[11px] text-slate-400 leading-relaxed">
              Verified &amp; secure payment options only.
            </p>
          </section>
        </aside>
      </div>

      {/* FULL-WIDTH FEATURED PRODUCTS GRID */}
      {featuredSection && (
        <section id="featured-store" aria-label="Featured Products" className="space-y-5 scroll-mt-24">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-violet-500/20">
            <div className="flex items-center gap-2.5 min-w-0">
              <Sparkles className="w-5 h-5 text-violet-400 shrink-0" aria-hidden="true" />
              <h2 className="font-display text-xl sm:text-2xl font-bold text-white truncate">
                {activeCategory === 'featured'
                  ? website.featuredSectionHeading || featuredSection.title || 'Featured Products'
                  : `${activeCategory} Store`}
              </h2>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              {activeCategory !== 'featured' && (
                <button
                  type="button"
                  onClick={() => setActiveCategory('featured')}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 cursor-pointer whitespace-nowrap"
                >
                  Show Featured
                </button>
              )}
              <Link
                to="/store"
                className="px-4 py-2 rounded-xl text-xs font-semibold bg-violet-600/20 hover:bg-violet-600/35 text-violet-200 border border-violet-500/40 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
              >
                <span>{featuredSection.ctaText || 'Shop Now'}</span>
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>

          {displayedProducts.length === 0 ? (
            <div className="volex-panel rounded-2xl p-10 text-center space-y-3">
              <p className="text-sm text-slate-300">
                No products found in {activeCategory}.
              </p>
              <button
                type="button"
                onClick={() => setActiveCategory('featured')}
                className="volex-glow-btn px-5 py-2.5 rounded-xl text-xs font-semibold text-white cursor-pointer"
              >
                Return to Featured
              </button>
            </div>
          ) : (
            <div className={productGridClass}>
              {displayedProducts.map((product) => (
                <ProductCard
                  key={product.id}
                  product={product}
                  onBuy={openCheckout}
                />
              ))}
            </div>
          )}
        </section>
      )}

      {/* Discord Community Banner */}
      <section
        aria-label="Join Discord"
        className="volex-panel rounded-2xl p-5 sm:p-6 flex flex-col sm:flex-row items-center justify-between gap-5"
      >
        <div className="flex flex-col sm:flex-row items-center gap-4 text-center sm:text-left min-w-0">
          <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl overflow-hidden border border-violet-500/35 bg-[#080a1a] shrink-0">
            <img
              src={DISCORD_GIFT_URL}
              alt="VOLEXMC Discord Mystery Gift"
              referrerPolicy="no-referrer"
              className="w-full h-full object-cover"
            />
          </div>
          <div className="space-y-1 min-w-0">
            <h2 className="font-display text-lg font-extrabold tracking-wide text-white">
              JOIN OUR DISCORD!
            </h2>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed max-w-xl">
              Get server news, updates, events, and giveaways!
            </p>
          </div>
        </div>
        <a
          href={siteConfig.discordUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="volex-glow-btn py-2.5 px-6 rounded-xl text-xs font-bold tracking-wider text-white inline-flex items-center justify-center gap-1.5 shrink-0 whitespace-nowrap"
        >
          <span>JOIN NOW</span>
          <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
        </a>
      </section>

      {/* Custom / Community Sections added via Website Editor */}
      {extraSections.map((sec) => renderExtraSection(sec))}

      {/* BOTTOM FEATURE BAR + NEED HELP CARD */}
      {guaranteesSection && !guaranteesBeforeStore && renderGuarantees()}
    </main>
  );
}

