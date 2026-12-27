import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
} from 'firebase/auth';
import {
  apiFetch as firebaseApiFetch,
  fetchPublicStoreFromFirestore,
  firebaseAuth,
  formatApiError,
  formatFirebaseAuthError,
  getCurrentIdToken,
  googleProvider,
  mapFirebaseUser,
  type AuthUser,
} from '../lib/firebase';
import type {
  AdminActivityLog,
  AdminAuthStatus,
  AdminSessionUser,
  AnnouncementItem,
  CartItem,
  CategoryItem,
  CouponItem,
  CurrencyCode,
  DeliveryAttemptLog,
  DeliveryQueueJob,
  MinecraftServerStatus,
  OrderItem,
  OrderStatus,
  PaymentMethodItem,
  PlayerNotificationItem,
  PlayerServerStats,
  ProductItem,
  RecentPurchasePublicItem,
  RefundRequestItem,
  ServerEventItem,
  ServerIntegrationStatus,
  ServerRuleItem,
  SiteConfig,
  StaffMemberItem,
  StoreRuntimeSettings,
  SupportTicketItem,
  TicketCategory,
  TicketStatus,
  UserProfile,
  WebsiteEditorConfig,
  WebsiteVersionSnapshot,
  WikiArticleItem,
} from '../types/store';
import {
  DEFAULT_ANNOUNCEMENTS,
  DEFAULT_CATEGORIES,
  DEFAULT_COUPONS,
  DEFAULT_EVENTS,
  DEFAULT_PAYMENT_METHODS,
  DEFAULT_PRODUCTS,
  DEFAULT_RULES,
  DEFAULT_RUNTIME_SETTINGS,
  DEFAULT_SITE_CONFIG,
  DEFAULT_STAFF,
  DEFAULT_WEBSITE_CONFIG,
  DEFAULT_WIKI_ARTICLES,
} from '../data/seedData';
import {
  addToCart,
  calculateCartSummary,
  createCartOrderPayload,
  createInitialOrderPayload,
  formatCurrencyPrice,
  reconcileCartWithCatalog,
  removeFromCart,
  sanitizeSlugId,
  sanitizeWebsiteConfig,
  updateCartQuantity,
} from '../utils/storeLogic';

const CART_STORAGE_KEY = 'volexmc_cart_v1';
const CURRENCY_STORAGE_KEY = 'volexmc_currency_v1';
const WISHLIST_STORAGE_KEY = 'volexmc_wishlist_v1';
const LEGACY_ADMIN_TOKEN_STORAGE_KEY = 'volexmc_admin_session_token_v1';

function wipeLegacyStoredAdminToken(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY);
    window.localStorage.removeItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function loadInitialCurrency(): CurrencyCode {
  if (typeof window === 'undefined') return 'INR';
  try {
    const val = window.localStorage.getItem(CURRENCY_STORAGE_KEY);
    return val === 'NPR' ? 'NPR' : 'INR';
  } catch {
    return 'INR';
  }
}

function loadInitialWishlist(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(WISHLIST_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as string[]) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

interface StoreContextValue {
  authReady: boolean;
  firestoreReady: boolean;
  firestoreError: string | null;
  user: AuthUser | null;
  userProfile: UserProfile | null;
  userRole: 'ADMIN' | 'USER' | null;
  adminRoleChecked: boolean;
  isAdmin: boolean;
  signInWithGoogle: () => Promise<void>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  registerWithEmail: (
    email: string,
    password: string,
    displayName?: string
  ) => Promise<{ needsEmailConfirmation: boolean }>;
  logout: () => Promise<void>;
  updateMinecraftUsername: (username: string) => Promise<void>;

  // Admin Auth Helpers (backed by Firebase Auth + Firestore users/{uid}.role)
  adminAuthChecked: boolean;
  adminAuthStatus: AdminAuthStatus | null;
  serverAdmin: AdminSessionUser | null;
  refreshAdminAuth: () => Promise<AdminAuthStatus | null>;
  loginAdmin: (params: {
    identifier: string;
    password: string;
    rememberMe?: boolean;
  }) => Promise<{ ok: boolean; error?: string; setupRequired?: boolean }>;
  logoutAdmin: () => Promise<void>;
  changeAdminPassword: (params: {
    currentPassword: string;
    newPassword: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  apiFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  playerFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  adminFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

  storeLoading: boolean;
  storeError: string | null;
  retryStoreLoad: () => Promise<void>;

  siteConfig: SiteConfig;
  publishedWebsite: WebsiteEditorConfig;
  websiteDraft: WebsiteEditorConfig;
  websiteVersions: WebsiteVersionSnapshot[];
  activityLogs: AdminActivityLog[];
  categories: CategoryItem[];
  products: ProductItem[];
  paymentMethods: PaymentMethodItem[];
  staff: StaffMemberItem[];
  wikiArticles: WikiArticleItem[];
  rules: ServerRuleItem[];
  orders: OrderItem[];
  allUsers: UserProfile[];
  supportTickets: SupportTicketItem[];

  // Currency & Runtime Network Data
  currency: CurrencyCode;
  setCurrency: (currency: CurrencyCode) => void;
  nprPerInrRate: number;
  formatPrice: (amountInr: number) => string;
  storeSettings: StoreRuntimeSettings;
  announcements: AnnouncementItem[];
  serverEvents: ServerEventItem[];
  recentPurchases: RecentPurchasePublicItem[];

  // Player Features: Wishlist, Compare, Notifications, Stats, Refunds
  wishlistIds: string[];
  toggleWishlist: (productId: string) => Promise<void>;
  compareIds: string[];
  toggleCompareProduct: (productId: string) => void;
  clearCompare: () => void;
  notifications: PlayerNotificationItem[];
  unreadNotificationCount: number;
  markNotificationRead: (notificationId?: string) => Promise<void>;
  playerServerStats: PlayerServerStats | null;
  submitRefundRequest: (orderId: string, reason: string) => Promise<void>;

  // Coupons
  appliedCoupon: { code: string; discountInr: number; description?: string } | null;
  validateCouponCode: (
    code: string,
    subtotalInr: number
  ) => Promise<{ valid: boolean; error?: string; discountInr: number }>;
  clearAppliedCoupon: () => void;

  // Admin Operations Extensions
  coupons: CouponItem[];
  deliveryJobs: DeliveryQueueJob[];
  deliveryLogs: DeliveryAttemptLog[];
  refundRequests: RefundRequestItem[];
  integrationStatus: ServerIntegrationStatus | null;

  serverStatus: MinecraftServerStatus | null;
  statusLoading: boolean;
  refreshServerStatus: () => Promise<void>;

  // Product Detail & Cart
  detailProduct: ProductItem | null;
  openProductDetail: (product: ProductItem) => void;
  closeProductDetail: () => void;

  cartItems: CartItem[];
  cartCount: number;
  cartTotalInr: number;
  isCartOpen: boolean;
  openCart: () => void;
  closeCart: () => void;
  addProductToCart: (product: ProductItem, quantity?: number) => void;
  updateCartQty: (productId: string, quantity: number) => void;
  removeCartProduct: (productId: string) => void;
  clearCart: () => void;

  // Checkout Modal
  selectedProduct: ProductItem | null;
  checkoutItems: CartItem[];
  isCartCheckout: boolean;
  openCheckout: (product: ProductItem) => void;
  openCartCheckout: () => void;
  closeCheckout: () => void;

  submitOrder: (params: {
    minecraftUsername: string;
    product: ProductItem;
    paymentMethod: PaymentMethodItem;
    paymentProofUrl: string;
    transactionRef?: string;
    couponCode?: string;
    discountInr?: number;
  }) => Promise<OrderItem>;

  submitCartOrder: (params: {
    minecraftUsername: string;
    items: CartItem[];
    paymentMethod: PaymentMethodItem;
    paymentProofUrl: string;
    transactionRef?: string;
    couponCode?: string;
    discountInr?: number;
  }) => Promise<OrderItem>;

  submitSupportTicket: (params: {
    minecraftUsername: string;
    subject: string;
    category: TicketCategory;
    message: string;
  }) => Promise<SupportTicketItem>;

  // Admin actions
  seedDatabaseDefaults: () => Promise<void>;
  saveProduct: (product: ProductItem) => Promise<void>;
  deleteProduct: (productId: string) => Promise<void>;
  saveCategory: (category: CategoryItem) => Promise<void>;
  deleteCategory: (categoryId: string) => Promise<void>;
  savePaymentMethod: (method: PaymentMethodItem) => Promise<void>;
  updateOrderStatus: (orderId: string, status: OrderStatus, adminNotes?: string) => Promise<void>;
  updateUserAccountStatus: (uid: string, status: 'Active' | 'Suspended') => Promise<void>;
  saveSiteConfig: (config: SiteConfig) => Promise<void>;
  saveWebsiteDraft: (draft: WebsiteEditorConfig) => Promise<WebsiteEditorConfig>;
  publishWebsiteDraft: (draft?: WebsiteEditorConfig) => Promise<WebsiteEditorConfig>;
  discardWebsiteDraft: () => Promise<WebsiteEditorConfig>;
  restoreWebsiteVersion: (versionId: string) => Promise<WebsiteEditorConfig | null>;
  refreshActivityLogs: () => Promise<void>;
  saveStaffMember: (member: StaffMemberItem) => Promise<void>;
  deleteStaffMember: (staffId: string) => Promise<void>;
  saveWikiArticle: (article: WikiArticleItem) => Promise<void>;
  deleteWikiArticle: (articleId: string) => Promise<void>;
  saveRule: (rule: ServerRuleItem) => Promise<void>;
  deleteRule: (ruleId: string) => Promise<void>;
  updateSupportTicket: (ticketId: string, status: TicketStatus, adminReply?: string) => Promise<void>;

  saveCoupon: (coupon: CouponItem) => Promise<void>;
  deleteCoupon: (couponId: string) => Promise<void>;
  enqueueOrderDelivery: (orderId: string) => Promise<number>;
  markDeliveryJobDelivered: (jobId: string) => Promise<void>;
  retryDeliveryJob: (jobId: string) => Promise<void>;
  decideRefundRequest: (
    refundId: string,
    decision: 'Approved' | 'Rejected',
    adminNote?: string
  ) => Promise<void>;
  saveAnnouncement: (item: AnnouncementItem) => Promise<void>;
  deleteAnnouncement: (id: string) => Promise<void>;
  saveServerEvent: (item: ServerEventItem) => Promise<void>;
  deleteServerEvent: (id: string) => Promise<void>;
  saveStoreSettings: (settings: StoreRuntimeSettings) => Promise<void>;
  rotatePluginKey: () => Promise<string>;
  saveRconConfig: (params: { host?: string; port?: number; password?: string }) => Promise<void>;
  exportDatabaseBackup: () => Promise<Record<string, unknown>>;
  restoreDatabaseBackup: (payload: unknown) => Promise<void>;
  approveManualPayment: (orderId: string, adminNotes?: string) => Promise<void>;
  rejectManualPayment: (orderId: string, reason?: string) => Promise<void>;
}

const StoreContext = createContext<StoreContextValue | null>(null);

function loadInitialCart(): CartItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CartItem[];
    return Array.isArray(parsed)
      ? parsed.filter((x) => x && x.product && typeof x.quantity === 'number')
      : [];
  } catch {
    return [];
  }
}

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const adminLoginInFlightRef = useRef(false);
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [hasServerAdminRole, setHasServerAdminRole] = useState(false);
  const [adminRoleChecked, setAdminRoleChecked] = useState(false);
  const [adminAuthChecked, setAdminAuthChecked] = useState(false);

  const [storeLoading, setStoreLoading] = useState(true);
  const [storeError, setStoreError] = useState<string | null>(null);

  const [siteConfig, setSiteConfig] = useState<SiteConfig>(DEFAULT_SITE_CONFIG);
  const [publishedWebsite, setPublishedWebsite] = useState<WebsiteEditorConfig>(DEFAULT_WEBSITE_CONFIG);
  const [websiteDraft, setWebsiteDraft] = useState<WebsiteEditorConfig>(DEFAULT_WEBSITE_CONFIG);
  const [websiteVersions, setWebsiteVersions] = useState<WebsiteVersionSnapshot[]>([]);
  const [categories, setCategories] = useState<CategoryItem[]>(DEFAULT_CATEGORIES);
  const [products, setProducts] = useState<ProductItem[]>(DEFAULT_PRODUCTS);
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethodItem[]>(DEFAULT_PAYMENT_METHODS);
  const [staff, setStaff] = useState<StaffMemberItem[]>(DEFAULT_STAFF);
  const [wikiArticles, setWikiArticles] = useState<WikiArticleItem[]>(DEFAULT_WIKI_ARTICLES);
  const [rules, setRules] = useState<ServerRuleItem[]>(DEFAULT_RULES);

  const [currency, setCurrencyState] = useState<CurrencyCode>(loadInitialCurrency);
  const [storeSettings, setStoreSettings] = useState<StoreRuntimeSettings>(DEFAULT_RUNTIME_SETTINGS);
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>(DEFAULT_ANNOUNCEMENTS);
  const [serverEvents, setServerEvents] = useState<ServerEventItem[]>(DEFAULT_EVENTS);
  const [recentPurchases, setRecentPurchases] = useState<RecentPurchasePublicItem[]>([]);

  const [coupons, setCoupons] = useState<CouponItem[]>(DEFAULT_COUPONS);
  const [deliveryJobs, setDeliveryJobs] = useState<DeliveryQueueJob[]>([]);
  const [deliveryLogs, setDeliveryLogs] = useState<DeliveryAttemptLog[]>([]);
  const [integrationStatus, setIntegrationStatus] = useState<ServerIntegrationStatus | null>(null);

  const [wishlistIds, setWishlistIds] = useState<string[]>(loadInitialWishlist);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [playerServerStats, setPlayerServerStats] = useState<PlayerServerStats | null>(null);
  const [appliedCoupon, setAppliedCoupon] = useState<{
    code: string;
    discountInr: number;
    description?: string;
  } | null>(null);

  const [serverOrders, setServerOrders] = useState<OrderItem[]>([]);
  const [orderSyncOverrides, setOrderSyncOverrides] = useState<
    Record<
      string,
      {
        status?: OrderStatus;
        refundStatus?: OrderItem['refundStatus'];
        deliveryStatus?: OrderItem['deliveryStatus'];
        adminNotes?: string;
      }
    >
  >({});
  const [serverUsers, setServerUsers] = useState<UserProfile[]>([]);
  const [serverTickets, setServerTickets] = useState<SupportTicketItem[]>([]);
  const [serverRefunds, setServerRefunds] = useState<RefundRequestItem[]>([]);
  const [serverLogs, setServerLogs] = useState<AdminActivityLog[]>([]);
  const [serverNotifications, setServerNotifications] = useState<PlayerNotificationItem[]>([]);

  const [serverStatus, setServerStatus] = useState<MinecraftServerStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);

  const [detailProduct, setDetailProduct] = useState<ProductItem | null>(null);
  const [cartItems, setCartItems] = useState<CartItem[]>(loadInitialCart);
  const [isCartOpen, setIsCartOpen] = useState(false);

  const [selectedProduct, setSelectedProduct] = useState<ProductItem | null>(null);
  const [checkoutItems, setCheckoutItems] = useState<CartItem[]>([]);
  const [isCartCheckout, setIsCartCheckout] = useState(false);

  const isAdmin = Boolean(user && hasServerAdminRole);
  const serverAdmin: AdminSessionUser | null = isAdmin && user
    ? {
        id: user.uid,
        email: user.email || '',
        username: user.displayName || (user.email ? user.email.split('@')[0] : 'admin'),
        role: 'admin',
        mustChangePassword: false,
      }
    : null;
  const adminAuthStatus: AdminAuthStatus = useMemo(
    () => ({
      configured: true,
      setupRequired: false,
      authenticated: isAdmin,
      admin: serverAdmin,
    }),
    [isAdmin, serverAdmin]
  );
  const userRole: 'ADMIN' | 'USER' | null = isAdmin ? 'ADMIN' : user ? 'USER' : null;

  const setCurrency = useCallback((next: CurrencyCode) => {
    setCurrencyState(next);
    try {
      window.localStorage.setItem(CURRENCY_STORAGE_KEY, next);
    } catch {
      // ignore storage error
    }
  }, []);

  const nprPerInrRate = storeSettings.nprPerInrRate || 1.6;
  const formatPrice = useCallback(
    (amountInr: number) => formatCurrencyPrice(amountInr, currency, nprPerInrRate),
    [currency, nprPerInrRate]
  );

  useEffect(() => {
    try {
      window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(cartItems));
    } catch {
      // ignore storage quota errors
    }
  }, [cartItems]);

  useEffect(() => {
    // Signed-in wishlists persist in Firestore keyed by Supabase user.id;
    // keep localStorage strictly for guest browsing convenience.
    if (user) return;
    try {
      window.localStorage.setItem(WISHLIST_STORAGE_KEY, JSON.stringify(wishlistIds));
    } catch {
      // ignore storage quota errors
    }
  }, [wishlistIds, user]);

  const apiFetch = useCallback(
    (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> =>
      firebaseApiFetch(input, init),
    []
  );

  const playerFetch = apiFetch;
  const adminFetch = apiFetch;

  const refreshAdminAuth = useCallback(async (): Promise<AdminAuthStatus | null> => {
    try {
      const idToken = await getCurrentIdToken();
      if (!idToken) {
        setHasServerAdminRole(false);
        return {
          configured: true,
          setupRequired: false,
          authenticated: false,
          admin: null,
        };
      }
      const res = await firebaseApiFetch('/api/auth/me');
      if (!res.ok) {
        setHasServerAdminRole(false);
        return null;
      }
      const data = (await res.json()) as {
        uid?: string;
        email?: string | null;
        displayName?: string;
        role?: string;
        isAdmin?: boolean;
      };
      const verifiedAdmin = Boolean(
        data.isAdmin || String(data.role || '').trim().toLowerCase() === 'admin'
      );
      setHasServerAdminRole(verifiedAdmin);
      return {
        configured: true,
        setupRequired: false,
        authenticated: verifiedAdmin,
        admin: verifiedAdmin
          ? {
              id: data.uid || '',
              email: data.email || '',
              username: data.displayName || (data.email ? data.email.split('@')[0] : 'admin'),
              role: 'admin',
              mustChangePassword: false,
            }
          : null,
      };
    } catch {
      return null;
    } finally {
      setAdminAuthChecked(true);
    }
  }, []);

  const hydratePublicOverrides = useCallback(async () => {
    setStoreLoading(true);
    try {
      let data: {
        siteConfig?: SiteConfig | null;
        websitePublished?: Partial<WebsiteEditorConfig> | null;
        categories?: CategoryItem[] | null;
        products?: ProductItem[] | null;
        paymentMethods?: PaymentMethodItem[] | null;
        staff?: StaffMemberItem[] | null;
        wikiArticles?: WikiArticleItem[] | null;
        rules?: ServerRuleItem[] | null;
        announcements?: AnnouncementItem[] | null;
        serverEvents?: ServerEventItem[] | null;
        storeSettings?: StoreRuntimeSettings | null;
        recentPurchases?: RecentPurchasePublicItem[] | null;
      };

      const res = await fetch('/api/store/public');
      if (!res.ok) {
        const errMsg = await formatApiError(
          res,
          `Failed to load store data (HTTP ${res.status}).`
        );
        console.warn('[StoreContext] /api/store/public failed:', errMsg);

        if (res.status === 403 || res.status === 503) {
          try {
            const direct = await fetchPublicStoreFromFirestore();
            data = direct as unknown as typeof data;
          } catch (clientErr) {
            console.error(
              '[StoreContext] Direct Firestore public read also failed:',
              clientErr
            );
            setStoreError(
              'Store data is temporarily unavailable. Please try again shortly.'
            );
            return;
          }
        } else {
          setStoreError(
            res.status >= 500 || res.status === 404
              ? 'Store data is temporarily unavailable. Please try again shortly.'
              : 'Unable to load the latest store data right now. Please try again.'
          );
          return;
        }
      } else {
        data = (await res.json()) as typeof data;
      }

      setStoreError(null);
      if (data.siteConfig) setSiteConfig({ ...DEFAULT_SITE_CONFIG, ...data.siteConfig });
      if (data.websitePublished) {
        setPublishedWebsite(sanitizeWebsiteConfig(data.websitePublished));
      } else if (data.siteConfig) {
        setPublishedWebsite((prev) =>
          sanitizeWebsiteConfig({
            ...prev,
            heroEyebrow: data.siteConfig?.heroEyebrow ?? prev.heroEyebrow,
            heroTitle: data.siteConfig?.heroTitle ?? prev.heroTitle,
            heroSubtitle: data.siteConfig?.heroSubtitle ?? prev.heroSubtitle,
            heroDescription: data.siteConfig?.heroDescription ?? prev.heroDescription,
            heroCtaText: data.siteConfig?.heroCtaText ?? prev.heroCtaText,
            heroImageUrl: data.siteConfig?.heroImageUrl ?? prev.heroImageUrl,
            announcementBanner: data.siteConfig?.announcementBanner ?? prev.announcementBanner,
            announcementEnabled:
              data.siteConfig?.announcementEnabled ?? prev.announcementEnabled,
          })
        );
      }
      if (Array.isArray(data.categories)) {
        setCategories([...data.categories].sort((a, b) => a.sortOrder - b.sortOrder));
      }
      if (Array.isArray(data.products)) {
        setProducts([...data.products].sort((a, b) => a.featuredOrder - b.featuredOrder));
      }
      if (Array.isArray(data.paymentMethods)) {
        setPaymentMethods([...data.paymentMethods].sort((a, b) => a.sortOrder - b.sortOrder));
      }
      if (Array.isArray(data.staff)) {
        setStaff([...data.staff].sort((a, b) => a.sortOrder - b.sortOrder));
      }
      if (Array.isArray(data.wikiArticles)) {
        setWikiArticles([...data.wikiArticles].sort((a, b) => a.sortOrder - b.sortOrder));
      }
      if (Array.isArray(data.rules)) {
        setRules([...data.rules].sort((a, b) => a.sortOrder - b.sortOrder));
      }
      if (Array.isArray(data.announcements)) {
        setAnnouncements(data.announcements);
      }
      if (Array.isArray(data.serverEvents)) {
        setServerEvents(data.serverEvents);
      }
      if (data.storeSettings) {
        setStoreSettings({ ...DEFAULT_RUNTIME_SETTINGS, ...data.storeSettings });
      }
      if (Array.isArray(data.recentPurchases)) {
        setRecentPurchases(data.recentPurchases);
      }
    } catch {
      setStoreError(
        'Could not connect to the store database. Showing last loaded state without overwriting data.'
      );
    } finally {
      setStoreLoading(false);
    }
  }, []);

  const hydratePlayerState = useCallback(async () => {
    if (!user) {
      setServerNotifications([]);
      setPlayerServerStats(null);
      setOrderSyncOverrides({});
      return;
    }
    try {
      const ign = userProfile?.minecraftUsername || '';
      const res = await playerFetch(
        `/api/player/state?uid=${encodeURIComponent(user.uid)}&ign=${encodeURIComponent(ign)}`
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        profile?: UserProfile | null;
        orders?: OrderItem[];
        supportTickets?: SupportTicketItem[];
        refundRequests?: RefundRequestItem[];
        notifications?: PlayerNotificationItem[];
        wishlistIds?: string[];
        orderSync?: Array<{
          id: string;
          status?: OrderStatus;
          refundStatus?: OrderItem['refundStatus'];
          deliveryStatus?: OrderItem['deliveryStatus'];
          adminNotes?: string;
        }>;
        playerStats?: PlayerServerStats | null;
      };
      if (data.profile) setUserProfile(data.profile);
      if (Array.isArray(data.notifications)) setServerNotifications(data.notifications);
      if (Array.isArray(data.wishlistIds) && data.wishlistIds.length > 0) {
        setWishlistIds(data.wishlistIds);
      }
      if (!isAdmin) {
        if (Array.isArray(data.orders)) setServerOrders(data.orders);
        if (Array.isArray(data.supportTickets)) setServerTickets(data.supportTickets);
        if (Array.isArray(data.refundRequests)) setServerRefunds(data.refundRequests);
      }
      if (Array.isArray(data.orderSync)) {
        const nextMap: Record<
          string,
          {
            status?: OrderStatus;
            refundStatus?: OrderItem['refundStatus'];
            deliveryStatus?: OrderItem['deliveryStatus'];
            adminNotes?: string;
          }
        > = {};
        for (const item of data.orderSync) {
          nextMap[item.id] = item;
        }
        setOrderSyncOverrides(nextMap);
      }
      if (data.playerStats !== undefined) setPlayerServerStats(data.playerStats);
    } catch {
      // ignore network errors
    }
  }, [user, userProfile?.minecraftUsername, isAdmin, playerFetch]);

  const hydrateServerAdminOverview = useCallback(async () => {
    if (!isAdmin) {
      if (!user) {
        setServerOrders([]);
        setServerTickets([]);
        setServerRefunds([]);
      }
      setServerUsers([]);
      setServerLogs([]);
      setDeliveryJobs([]);
      setDeliveryLogs([]);
      setWebsiteVersions([]);
      setIntegrationStatus(null);
      return;
    }
    try {
      const res = await adminFetch('/api/admin/overview');
      if (!res.ok) {
        const errMsg = await formatApiError(
          res,
          `Failed to load admin overview (HTTP ${res.status}).`
        );
        console.error('[StoreContext] /api/admin/overview failed:', errMsg);
        setStoreError(errMsg);
        return;
      }
      const data = (await res.json()) as {
        orders?: OrderItem[];
        users?: UserProfile[];
        supportTickets?: SupportTicketItem[];
        activityLogs?: AdminActivityLog[];
        websitePublished?: Partial<WebsiteEditorConfig> | null;
        websiteDraft?: Partial<WebsiteEditorConfig> | null;
        websiteVersions?: WebsiteVersionSnapshot[];
        coupons?: CouponItem[];
        deliveryJobs?: DeliveryQueueJob[];
        deliveryLogs?: DeliveryAttemptLog[];
        refundRequests?: RefundRequestItem[];
        announcements?: AnnouncementItem[];
        serverEvents?: ServerEventItem[];
        storeSettings?: StoreRuntimeSettings;
        integrationStatus?: ServerIntegrationStatus;
      };
      setStoreError(null);
      if (Array.isArray(data.orders)) setServerOrders(data.orders);
      if (Array.isArray(data.users)) setServerUsers(data.users);
      if (Array.isArray(data.supportTickets)) setServerTickets(data.supportTickets);
      if (Array.isArray(data.activityLogs)) setServerLogs(data.activityLogs);
      if (Array.isArray(data.websiteVersions)) setWebsiteVersions(data.websiteVersions);
      if (Array.isArray(data.coupons)) setCoupons(data.coupons);
      if (Array.isArray(data.deliveryJobs)) setDeliveryJobs(data.deliveryJobs);
      if (Array.isArray(data.deliveryLogs)) setDeliveryLogs(data.deliveryLogs);
      if (Array.isArray(data.refundRequests)) setServerRefunds(data.refundRequests);
      if (Array.isArray(data.announcements)) setAnnouncements(data.announcements);
      if (Array.isArray(data.serverEvents)) setServerEvents(data.serverEvents);
      if (data.storeSettings) setStoreSettings(data.storeSettings);
      if (data.integrationStatus) setIntegrationStatus(data.integrationStatus);
      if (data.websitePublished) {
        setPublishedWebsite(sanitizeWebsiteConfig(data.websitePublished));
      }
      if (data.websiteDraft) {
        setWebsiteDraft(sanitizeWebsiteConfig(data.websiteDraft));
      } else if (data.websitePublished) {
        setWebsiteDraft(sanitizeWebsiteConfig(data.websitePublished));
      }
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to load latest admin overview from Firestore.';
      console.error('[StoreContext] /api/admin/overview error:', err);
      setStoreError(msg);
    }
  }, [isAdmin, user, adminFetch]);

  const refreshActivityLogs = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await adminFetch('/api/admin/activity-logs');
      if (!res.ok) return;
      const data = (await res.json()) as { logs?: AdminActivityLog[] };
      if (Array.isArray(data.logs)) setServerLogs(data.logs);
    } catch {
      // ignore
    }
  }, [isAdmin, adminFetch]);

  useEffect(() => {
    wipeLegacyStoredAdminToken();
    void hydratePublicOverrides();
  }, [hydratePublicOverrides]);

  useEffect(() => {
    void hydrateServerAdminOverview();
  }, [hydrateServerAdminOverview, isAdmin]);

  useEffect(() => {
    void hydratePlayerState();
  }, [hydratePlayerState]);

  // Proactively refresh Firebase ID token every 45 minutes (before the 1-hour expiry)
  useEffect(() => {
    if (!user) return;
    const interval = window.setInterval(() => {
      void getCurrentIdToken(true);
    }, 45 * 60 * 1000);
    return () => window.clearInterval(interval);
  }, [user]);

  // Firebase Auth session management & server-side Firestore role verification
  useEffect(() => {
    const auth = firebaseAuth;
    if (!auth) {
      setUser(null);
      setUserProfile(null);
      setHasServerAdminRole(false);
      setAdminRoleChecked(true);
      setAdminAuthChecked(true);
      setAuthReady(true);
      return;
    }

    let cancelled = false;

    const unsubscribe = onAuthStateChanged(auth, async (fbUser) => {
      if (cancelled) return;
      if (adminLoginInFlightRef.current) {
        return;
      }
      const nextUser = mapFirebaseUser(fbUser);
      setAdminRoleChecked(false);
      setUser(nextUser);

      if (!fbUser || !nextUser) {
        setUserProfile(null);
        setHasServerAdminRole(false);
        setServerOrders([]);
        setServerTickets([]);
        setServerRefunds([]);
        setServerNotifications([]);
        setOrderSyncOverrides({});
        setPlayerServerStats(null);
        setAdminRoleChecked(true);
        setAdminAuthChecked(true);
        setAuthReady(true);
        return;
      }

      try {
        const idToken = await fbUser.getIdToken();
        if (cancelled) return;

        const authHeaders: Record<string, string> = {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': 'application/json',
        };

        const meRes = await fetch('/api/auth/me', { headers: authHeaders });
        if (cancelled) return;

        let isVerifiedAdmin = false;
        if (meRes.ok) {
          const meData = (await meRes.json()) as {
            isAdmin?: boolean;
            role?: string;
            displayName?: string;
            photoURL?: string;
            profile?: UserProfile | null;
          };
          isVerifiedAdmin = Boolean(
            meData.isAdmin || String(meData.role || '').trim().toLowerCase() === 'admin'
          );
          setHasServerAdminRole(isVerifiedAdmin);
          if (meData.profile) {
            setUserProfile(meData.profile);
          } else {
            const now = new Date().toISOString();
            setUserProfile({
              uid: nextUser.uid,
              email: nextUser.email || '',
              displayName: meData.displayName || nextUser.displayName,
              photoURL: meData.photoURL || nextUser.photoURL,
              role: isVerifiedAdmin ? 'admin' : 'user',
              status: 'Active',
              createdAt: now,
              updatedAt: now,
            });
          }
        } else {
          const errMsg = await formatApiError(
            meRes,
            `Failed to verify session role (HTTP ${meRes.status}).`
          );
          console.warn('Firebase session role check error:', errMsg);
          setHasServerAdminRole(false);
          setStoreError(
            (prev) =>
              prev || 'Unable to verify your account right now. Please try again shortly.'
          );
        }

        if (nextUser.email) {
          void fetch('/api/users/sync', {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              uid: nextUser.uid,
              email: nextUser.email,
              displayName: nextUser.displayName,
              photoURL: nextUser.photoURL,
            }),
          }).catch(() => undefined);
        }
      } catch (err) {
        console.warn('Firebase session verification error:', err);
        setHasServerAdminRole(false);
      } finally {
        if (!cancelled) {
          setAdminRoleChecked(true);
          setAdminAuthChecked(true);
          setAuthReady(true);
        }
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // Merge orders with live delivery/refund status overrides from server
  const orders = useMemo(() => {
    return serverOrders.map((o) => {
      const sync = orderSyncOverrides[o.id];
      return sync ? { ...o, ...sync } : o;
    });
  }, [serverOrders, orderSyncOverrides]);

  const allUsers = serverUsers;
  const supportTickets = serverTickets;
  const refundRequests = serverRefunds;
  const activityLogs = serverLogs;
  const notifications = serverNotifications;

  // Always reconcile cached cart and active checkout items against live catalog products
  const resolvedCartItems = useMemo(
    () => reconcileCartWithCatalog(cartItems, products),
    [cartItems, products]
  );

  const resolvedSelectedProduct = useMemo(() => {
    if (!selectedProduct) return null;
    return products.find((p) => p.id === selectedProduct.id) || selectedProduct;
  }, [selectedProduct, products]);

  const resolvedCheckoutItems = useMemo(
    () => reconcileCartWithCatalog(checkoutItems, products),
    [checkoutItems, products]
  );

  const cartSummary = useMemo(
    () => calculateCartSummary(resolvedCartItems),
    [resolvedCartItems]
  );

  const refreshServerStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const res = await fetch(`/api/server-status?ip=${encodeURIComponent(siteConfig.serverIp)}`);
      if (res.ok) {
        const data = (await res.json()) as MinecraftServerStatus;
        setServerStatus(data);
      }
    } catch {
      // keep previous
    } finally {
      setStatusLoading(false);
    }
  }, [siteConfig.serverIp]);

  useEffect(() => {
    void refreshServerStatus();
    const interval = setInterval(() => {
      void refreshServerStatus();
    }, 45_000);
    return () => clearInterval(interval);
  }, [refreshServerStatus]);

  const signInWithGoogle = useCallback(async () => {
    const auth = firebaseAuth;
    if (!auth) {
      throw new Error(
        'Firebase authentication is not configured. Set VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN, and VITE_FIREBASE_PROJECT_ID.'
      );
    }
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      throw new Error(formatFirebaseAuthError(err, 'Google authentication failed.'));
    }
  }, []);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    const auth = firebaseAuth;
    if (!auth) {
      throw new Error(
        'Firebase authentication is not configured. Set VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN, and VITE_FIREBASE_PROJECT_ID.'
      );
    }
    try {
      await signInWithEmailAndPassword(auth, email.trim(), password);
    } catch (err) {
      throw new Error(formatFirebaseAuthError(err, 'Email sign-in failed.'));
    }
  }, []);

  const registerWithEmail = useCallback(
    async (
      email: string,
      password: string,
      displayName?: string
    ): Promise<{ needsEmailConfirmation: boolean }> => {
      const auth = firebaseAuth;
      if (!auth) {
        throw new Error(
          'Firebase authentication is not configured. Set VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN, and VITE_FIREBASE_PROJECT_ID.'
        );
      }
      try {
        const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
        if (displayName?.trim()) {
          await updateProfile(credential.user, { displayName: displayName.trim() }).catch(
            () => undefined
          );
        }
        return { needsEmailConfirmation: false };
      } catch (err) {
        throw new Error(formatFirebaseAuthError(err, 'Account registration failed.'));
      }
    },
    []
  );

  const logout = useCallback(async () => {
    if (firebaseAuth) {
      await signOut(firebaseAuth).catch(() => undefined);
    }
    wipeLegacyStoredAdminToken();
    setUser(null);
    setUserProfile(null);
    setHasServerAdminRole(false);
    setServerOrders([]);
    setServerTickets([]);
    setServerRefunds([]);
    setServerNotifications([]);
    setOrderSyncOverrides({});
    setPlayerServerStats(null);
  }, []);

  const loginAdmin = useCallback(
    async (params: {
      identifier: string;
      password: string;
      rememberMe?: boolean;
    }): Promise<{ ok: boolean; error?: string; setupRequired?: boolean }> => {
      const auth = firebaseAuth;
      if (!auth) {
        return {
          ok: false,
          error:
            'Firebase authentication is not configured. Set VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN, and VITE_FIREBASE_PROJECT_ID.',
        };
      }
      const email = params.identifier.trim();
      if (!email || !params.password) {
        return { ok: false, error: 'Enter both your admin email and password.' };
      }

      adminLoginInFlightRef.current = true;
      try {
        const cred = await signInWithEmailAndPassword(auth, email, params.password);
        const idToken = await cred.user.getIdToken(true);
        const meRes = await fetch('/api/auth/me', {
          headers: {
            Authorization: `Bearer ${idToken}`,
          },
        });

        if (!meRes.ok) {
          const errMsg = await formatApiError(
            meRes,
            `Failed to verify admin role (HTTP ${meRes.status}).`
          );
          await signOut(auth).catch(() => undefined);
          setUser(null);
          setUserProfile(null);
          setHasServerAdminRole(false);
          setAdminRoleChecked(true);
          setAdminAuthChecked(true);
          return { ok: false, error: errMsg };
        }

        const data = (await meRes.json()) as {
          isAdmin?: boolean;
          role?: string;
          displayName?: string;
          photoURL?: string;
          profile?: UserProfile | null;
        };
        const verifiedAdmin = Boolean(
          data.isAdmin || String(data.role || '').trim().toLowerCase() === 'admin'
        );
        if (!verifiedAdmin) {
          await signOut(auth).catch(() => undefined);
          setUser(null);
          setUserProfile(null);
          setHasServerAdminRole(false);
          setAdminRoleChecked(true);
          setAdminAuthChecked(true);
          return {
            ok: false,
            error:
              'This Firebase account does not have role "admin" in Firestore users/{uid}.',
          };
        }

        const nextUser = mapFirebaseUser(cred.user);
        setUser(nextUser);
        if (data.profile) {
          setUserProfile(data.profile);
        } else if (nextUser) {
          const now = new Date().toISOString();
          setUserProfile({
            uid: nextUser.uid,
            email: nextUser.email || '',
            displayName: data.displayName || nextUser.displayName,
            photoURL: data.photoURL || nextUser.photoURL,
            role: 'admin',
            status: 'Active',
            createdAt: now,
            updatedAt: now,
          });
        }
        setHasServerAdminRole(true);
        setAdminRoleChecked(true);
        setAdminAuthChecked(true);
        setAuthReady(true);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: formatFirebaseAuthError(err, 'Admin login failed.'),
        };
      } finally {
        adminLoginInFlightRef.current = false;
      }
    },
    []
  );

  const logoutAdmin = useCallback(async () => {
    await logout();
  }, [logout]);

  const changeAdminPassword = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    return {
      ok: false,
      error: 'Admin passwords are managed directly in Firebase Authentication.',
    };
  }, []);

  const updateMinecraftUsername = useCallback(
    async (username: string) => {
      if (!user) throw new Error('Sign in required.');
      const trimmed = username.trim();
      const res = await playerFetch('/api/player/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ minecraftUsername: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        profile?: UserProfile;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Could not update Minecraft username.');
      }
      if (data.profile) {
        setUserProfile(data.profile);
      } else {
        setUserProfile((prev) => (prev ? { ...prev, minecraftUsername: trimmed } : prev));
      }
    },
    [user, playerFetch]
  );

  const toggleWishlist = useCallback(
    async (productId: string) => {
      const alreadySaved = wishlistIds.includes(productId);
      setWishlistIds((prev) =>
        alreadySaved ? prev.filter((id) => id !== productId) : [...prev, productId]
      );
      if (user) {
        try {
          const res = await playerFetch('/api/player/wishlist', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uid: user.uid, productId }),
          });
          if (res.ok) {
            const data = (await res.json()) as { wishlistIds?: string[] };
            if (Array.isArray(data.wishlistIds)) setWishlistIds(data.wishlistIds);
          }
        } catch {
          // keep optimistic local state
        }
      }
    },
    [user, wishlistIds, playerFetch]
  );

  const toggleCompareProduct = useCallback((productId: string) => {
    setCompareIds((prev) => {
      if (prev.includes(productId)) return prev.filter((id) => id !== productId);
      if (prev.length >= 3) return [...prev.slice(1), productId];
      return [...prev, productId];
    });
  }, []);

  const clearCompare = useCallback(() => setCompareIds([]), []);

  const unreadNotificationCount = useMemo(
    () => notifications.filter((n) => !n.read).length,
    [notifications]
  );

  const markNotificationRead = useCallback(
    async (notificationId?: string) => {
      setServerNotifications((prev) =>
        prev.map((n) => (!notificationId || n.id === notificationId ? { ...n, read: true } : n))
      );
      if (!user) return;
      try {
        await playerFetch('/api/player/notifications/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: user.uid, notificationId }),
        });
      } catch {
        // ignore
      }
    },
    [user, playerFetch]
  );

  const submitRefundRequest = useCallback(
    async (orderId: string, reason: string) => {
      if (!user) throw new Error('Sign in required to request a refund.');
      const trimmedReason = reason.trim();
      const res = await playerFetch('/api/player/refund-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, userId: user.uid, reason: trimmedReason }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Could not submit refund request.');
      }
      await hydratePlayerState();
    },
    [user, hydratePlayerState, playerFetch]
  );

  const validateCouponCode = useCallback(async (code: string, subtotalInr: number) => {
    const res = await fetch('/api/coupons/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, subtotalInr }),
    });
    const data = (await res.json()) as {
      valid: boolean;
      code?: string;
      description?: string;
      discountInr?: number;
      error?: string;
    };
    if (!res.ok || !data.valid || !data.code) {
      return {
        valid: false,
        discountInr: 0,
        error: data.error || 'Invalid coupon code.',
      };
    }
    setAppliedCoupon({
      code: data.code,
      discountInr: data.discountInr || 0,
      description: data.description,
    });
    return { valid: true, discountInr: data.discountInr || 0 };
  }, []);

  const clearAppliedCoupon = useCallback(() => setAppliedCoupon(null), []);

  // Detail & Cart Controls
  const openProductDetail = useCallback((product: ProductItem) => {
    setDetailProduct(product);
  }, []);

  const closeProductDetail = useCallback(() => {
    setDetailProduct(null);
  }, []);

  const openCart = useCallback(() => setIsCartOpen(true), []);
  const closeCart = useCallback(() => setIsCartOpen(false), []);

  const addProductToCart = useCallback((product: ProductItem, quantity = 1) => {
    setCartItems((prev) => addToCart(prev, product, quantity));
  }, []);

  const updateCartQty = useCallback((productId: string, quantity: number) => {
    setCartItems((prev) => updateCartQuantity(prev, productId, quantity));
  }, []);

  const removeCartProduct = useCallback((productId: string) => {
    setCartItems((prev) => removeFromCart(prev, productId));
  }, []);

  const clearCart = useCallback(() => {
    setCartItems([]);
    setAppliedCoupon(null);
  }, []);

  const openCheckout = useCallback(
    (product: ProductItem) => {
      const fresh = products.find((p) => p.id === product.id) || product;
      setIsCartCheckout(false);
      setSelectedProduct(fresh);
      setCheckoutItems([{ product: fresh, quantity: 1 }]);
    },
    [products]
  );

  const openCartCheckout = useCallback(() => {
    if (resolvedCartItems.length === 0) return;
    setIsCartOpen(false);
    setIsCartCheckout(true);
    setSelectedProduct(resolvedCartItems[0].product);
    setCheckoutItems(resolvedCartItems);
  }, [resolvedCartItems]);

  const closeCheckout = useCallback(() => {
    setSelectedProduct(null);
    setCheckoutItems([]);
    setIsCartCheckout(false);
  }, []);

  const submitCartOrder = useCallback(
    async (params: {
      minecraftUsername: string;
      items: CartItem[];
      paymentMethod: PaymentMethodItem;
      paymentProofUrl: string;
      transactionRef?: string;
      couponCode?: string;
      discountInr?: number;
    }): Promise<OrderItem> => {
      if (!user) {
        throw new Error('Please sign in before submitting your order.');
      }
      const orderId = `ord_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const trimmedRef = (params.transactionRef || '').trim();
      if (trimmedRef.length < 3) {
        throw new Error('Transaction ID / Reference Code is required.');
      }

      const serverRes = await playerFetch('/api/orders/manual-esewa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: orderId,
          minecraftUsername: params.minecraftUsername,
          items: params.items.map((item) => ({
            productId: item.product.id,
            quantity: item.quantity,
          })),
          paymentMethodId: params.paymentMethod.id,
          paymentMethodName: params.paymentMethod.name,
          paymentProofUrl: params.paymentProofUrl,
          transactionId: trimmedRef,
          couponCode: params.couponCode,
        }),
      });
      const serverData = (await serverRes.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        amountInr?: number;
        amountNpr?: number;
        commands?: string[];
        order?: OrderItem;
      };
      if (!serverRes.ok || !serverData.ok) {
        throw new Error(serverData.error || 'Could not submit payment verification order.');
      }

      const payload = createCartOrderPayload({
        id: orderId,
        userId: user.uid,
        customerEmail: user.email || undefined,
        minecraftUsername: params.minecraftUsername,
        items: params.items,
        paymentMethod: params.paymentMethod,
        paymentProofUrl: params.paymentProofUrl,
        transactionRef: trimmedRef,
        couponCode: params.couponCode,
        discountInr: params.discountInr,
        amountNpr: serverData.amountNpr,
        commands: serverData.commands,
        currencyDisplayed: 'NPR',
      });

      const created: OrderItem = {
        ...(serverData.order || payload),
        createdAt: serverData.order?.createdAt || new Date().toISOString(),
        updatedAt: serverData.order?.updatedAt || new Date().toISOString(),
      };
      setServerOrders((prev) => [created, ...prev.filter((o) => o.id !== orderId)]);
      void hydratePlayerState();
      if (isCartCheckout) {
        setCartItems([]);
        setAppliedCoupon(null);
      }
      return created;
    },
    [user, isCartCheckout, hydratePlayerState, playerFetch]
  );

  const submitOrder = useCallback(
    async (params: {
      minecraftUsername: string;
      product: ProductItem;
      paymentMethod: PaymentMethodItem;
      paymentProofUrl: string;
      transactionRef?: string;
      couponCode?: string;
      discountInr?: number;
    }): Promise<OrderItem> => {
      if (!user) {
        throw new Error('Please sign in before submitting your order.');
      }
      const orderId = `ord_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const trimmedRef = (params.transactionRef || '').trim();
      if (trimmedRef.length < 3) {
        throw new Error('Transaction ID / Reference Code is required.');
      }

      const serverRes = await playerFetch('/api/orders/manual-esewa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: orderId,
          minecraftUsername: params.minecraftUsername,
          items: [{ productId: params.product.id, quantity: 1 }],
          paymentMethodId: params.paymentMethod.id,
          paymentMethodName: params.paymentMethod.name,
          paymentProofUrl: params.paymentProofUrl,
          transactionId: trimmedRef,
          couponCode: params.couponCode,
        }),
      });
      const serverData = (await serverRes.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        amountNpr?: number;
        commands?: string[];
        order?: OrderItem;
      };
      if (!serverRes.ok || !serverData.ok) {
        throw new Error(serverData.error || 'Could not submit payment verification order.');
      }

      const payload = createInitialOrderPayload({
        id: orderId,
        userId: user.uid,
        customerEmail: user.email || undefined,
        minecraftUsername: params.minecraftUsername,
        product: params.product,
        paymentMethod: params.paymentMethod,
        paymentProofUrl: params.paymentProofUrl,
        transactionRef: trimmedRef,
        couponCode: params.couponCode,
        discountInr: params.discountInr,
        amountNpr: serverData.amountNpr,
        commands: serverData.commands,
        currencyDisplayed: 'NPR',
      });

      const created: OrderItem = {
        ...(serverData.order || payload),
        createdAt: serverData.order?.createdAt || new Date().toISOString(),
        updatedAt: serverData.order?.updatedAt || new Date().toISOString(),
      };
      setServerOrders((prev) => [created, ...prev.filter((o) => o.id !== orderId)]);
      void hydratePlayerState();
      setAppliedCoupon(null);
      return created;
    },
    [user, hydratePlayerState, playerFetch]
  );

  const submitSupportTicket = useCallback(
    async (params: {
      minecraftUsername: string;
      subject: string;
      category: TicketCategory;
      message: string;
    }): Promise<SupportTicketItem> => {
      if (!user) {
        throw new Error('Please sign in to submit a support ticket.');
      }
      const ticketId = `tkt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const now = new Date().toISOString();
      const created: SupportTicketItem = {
        id: ticketId,
        userId: user.uid,
        minecraftUsername: params.minecraftUsername.trim(),
        subject: params.subject.trim(),
        category: params.category,
        message: params.message.trim(),
        status: 'Open',
        createdAt: now,
        updatedAt: now,
      };
      const res = await playerFetch('/api/tickets/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(created),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || 'Could not submit support ticket.');
      }
      setServerTickets((prev) => [created, ...prev.filter((t) => t.id !== ticketId)]);
      return created;
    },
    [user, playerFetch]
  );

  // Admin Operations (all authenticated & role-verified on the Express server)
  const seedDatabaseDefaults = useCallback(async () => {
    if (!isAdmin) throw new Error('Admin access required.');
    const res = await adminFetch('/api/admin/seed-defaults', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteConfig: DEFAULT_SITE_CONFIG,
        categories: DEFAULT_CATEGORIES,
        products: DEFAULT_PRODUCTS,
        paymentMethods: DEFAULT_PAYMENT_METHODS,
        staff: DEFAULT_STAFF,
        wikiArticles: DEFAULT_WIKI_ARTICLES,
        rules: DEFAULT_RULES,
      }),
    });
    if (!res.ok) throw new Error('Failed to sync defaults on server.');
    await hydratePublicOverrides();
  }, [isAdmin, adminFetch, hydratePublicOverrides]);

  const saveProduct = useCallback(
    async (product: ProductItem) => {
      const id = product.id || sanitizeSlugId(product.name) || `prod_${Date.now()}`;
      const clean: ProductItem = {
        id,
        name: product.name.trim(),
        category: product.category.trim(),
        description: product.description.trim(),
        perks: (product.perks || []).map((p) => p.trim()).filter(Boolean).slice(0, 12),
        priceInr: Number(product.priceInr),
        imageUrl: product.imageUrl.trim(),
        accentColor: product.accentColor,
        badge: product.badge || '',
        featured: Boolean(product.featured),
        featuredOrder: Number(product.featuredOrder) || 1,
        active: Boolean(product.active),
        ...(product.stock !== undefined ? { stock: product.stock } : {}),
        ...(product.limitedOfferEndsAt ? { limitedOfferEndsAt: product.limitedOfferEndsAt } : {}),
        ...(product.popular !== undefined ? { popular: Boolean(product.popular) } : {}),
        ...(product.deliveryCommands && product.deliveryCommands.length > 0
          ? { deliveryCommands: product.deliveryCommands.map((c) => c.trim()).filter(Boolean) }
          : {}),
        ...(product.compareSpecs ? { compareSpecs: product.compareSpecs } : {}),
        ...(product.tags ? { tags: product.tags } : {}),
      };

      let previousProducts: ProductItem[] | null = null;
      setProducts((prev) => {
        previousProducts = prev;
        const exists = prev.some((p) => p.id === id);
        const next = exists ? prev.map((p) => (p.id === id ? clean : p)) : [...prev, clean];
        return next.sort((a, b) => a.featuredOrder - b.featuredOrder);
      });

      const res = await adminFetch(`/api/admin/products/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) {
        const errMsg = await formatApiError(res, 'Failed to save product.');
        if (previousProducts) setProducts(previousProducts);
        throw new Error(errMsg);
      }
      const data = (await res.json().catch(() => ({}))) as { item?: ProductItem };
      if (data.item) {
        const verified = data.item;
        setProducts((prev) =>
          prev
            .map((p) => (p.id === id ? verified : p))
            .sort((a, b) => a.featuredOrder - b.featuredOrder)
        );
      }
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const deleteProduct = useCallback(
    async (productId: string) => {
      setProducts((prev) => prev.filter((p) => p.id !== productId));
      const res = await adminFetch(`/api/admin/products/${encodeURIComponent(productId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete product.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveCategory = useCallback(
    async (category: CategoryItem) => {
      const slug = category.slug || sanitizeSlugId(category.name) || `cat-${Date.now()}`;
      const id = category.id || slug;
      const clean: CategoryItem = {
        id,
        name: category.name.trim(),
        slug,
        icon: category.icon || 'star',
        sortOrder: Number(category.sortOrder) || 1,
        active: Boolean(category.active),
      };
      setCategories((prev) => {
        const exists = prev.some((c) => c.id === id);
        const next = exists ? prev.map((c) => (c.id === id ? clean : c)) : [...prev, clean];
        return next.sort((a, b) => a.sortOrder - b.sortOrder);
      });
      const res = await adminFetch(`/api/admin/categories/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) throw new Error('Failed to save category.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const deleteCategory = useCallback(
    async (categoryId: string) => {
      setCategories((prev) => prev.filter((c) => c.id !== categoryId));
      const res = await adminFetch(`/api/admin/categories/${encodeURIComponent(categoryId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete category.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const savePaymentMethod = useCallback(
    async (method: PaymentMethodItem) => {
      const id = method.id || sanitizeSlugId(method.name) || `pay_${Date.now()}`;
      const clean: PaymentMethodItem = {
        id,
        name: method.name.trim(),
        type: method.type,
        enabled: Boolean(method.enabled),
        instructions: method.instructions.trim(),
        ...(method.qrImageUrl ? { qrImageUrl: method.qrImageUrl } : {}),
        ...(method.accountLabel ? { accountLabel: method.accountLabel.trim() } : {}),
        ...(method.accountValue ? { accountValue: method.accountValue.trim() } : {}),
        sortOrder: Number(method.sortOrder) || 1,
      };
      setPaymentMethods((prev) =>
        prev.map((m) => (m.id === id ? clean : m)).sort((a, b) => a.sortOrder - b.sortOrder)
      );
      const res = await adminFetch(`/api/admin/payment-methods/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) throw new Error('Failed to update payment method.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const updateOrderStatus = useCallback(
    async (orderId: string, status: OrderStatus, adminNotes?: string) => {
      setServerOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? { ...o, status, ...(adminNotes !== undefined ? { adminNotes: adminNotes.trim() } : {}) }
            : o
        )
      );
      const res = await adminFetch(`/api/admin/orders/${encodeURIComponent(orderId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, adminNotes }),
      });
      if (!res.ok) throw new Error('Failed to update order status.');
      const data = (await res.json()) as {
        deliveryJobs?: DeliveryQueueJob[];
        deliveryLogs?: DeliveryAttemptLog[];
      };
      if (Array.isArray(data.deliveryJobs)) setDeliveryJobs(data.deliveryJobs);
      if (Array.isArray(data.deliveryLogs)) setDeliveryLogs(data.deliveryLogs);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const updateUserAccountStatus = useCallback(
    async (uid: string, status: 'Active' | 'Suspended') => {
      setServerUsers((prev) => prev.map((u) => (u.uid === uid ? { ...u, status } : u)));
      const res = await adminFetch(`/api/admin/users/${encodeURIComponent(uid)}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error('Failed to update user status.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveSiteConfig = useCallback(
    async (config: SiteConfig) => {
      const previous = siteConfig;
      setSiteConfig(config);
      const res = await adminFetch('/api/admin/site-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      });
      if (!res.ok) {
        setSiteConfig(previous);
        throw new Error(await formatApiError(res, 'Failed to save server configuration.'));
      }
      const data = (await res.json().catch(() => ({}))) as { siteConfig?: SiteConfig };
      if (data.siteConfig) {
        setSiteConfig({ ...previous, ...data.siteConfig });
      }
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs, siteConfig]
  );

  const saveWebsiteDraft = useCallback(
    async (draft: WebsiteEditorConfig): Promise<WebsiteEditorConfig> => {
      const previous = websiteDraft;
      const clean = sanitizeWebsiteConfig(draft);
      setWebsiteDraft(clean);
      const res = await adminFetch('/api/admin/website/draft', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) {
        setWebsiteDraft(previous);
        throw new Error(await formatApiError(res, 'Failed to save website draft.'));
      }
      const data = (await res.json().catch(() => ({}))) as {
        draft?: Partial<WebsiteEditorConfig>;
      };
      const verified = data.draft ? sanitizeWebsiteConfig(data.draft) : clean;
      setWebsiteDraft(verified);
      void refreshActivityLogs();
      return verified;
    },
    [adminFetch, refreshActivityLogs, websiteDraft]
  );

  const publishWebsiteDraft = useCallback(
    async (draft?: WebsiteEditorConfig): Promise<WebsiteEditorConfig> => {
      const previousPublished = publishedWebsite;
      const previousDraft = websiteDraft;
      const previousSiteConfig = siteConfig;
      const clean = sanitizeWebsiteConfig(draft || websiteDraft);
      setPublishedWebsite(clean);
      setWebsiteDraft(clean);
      setSiteConfig((prev) => ({
        ...prev,
        heroEyebrow: clean.heroEyebrow,
        heroTitle: clean.heroTitle,
        heroSubtitle: clean.heroSubtitle,
        heroDescription: clean.heroDescription,
        heroCtaText: clean.heroCtaText,
        heroImageUrl: clean.heroImageUrl,
        announcementBanner: clean.announcementBanner,
        announcementEnabled: clean.announcementEnabled,
      }));
      const res = await adminFetch('/api/admin/website/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) {
        setPublishedWebsite(previousPublished);
        setWebsiteDraft(previousDraft);
        setSiteConfig(previousSiteConfig);
        throw new Error(await formatApiError(res, 'Failed to publish website changes.'));
      }
      const data = (await res.json().catch(() => ({}))) as {
        published?: Partial<WebsiteEditorConfig>;
        siteConfig?: SiteConfig;
        versions?: WebsiteVersionSnapshot[];
      };
      const verified = data.published ? sanitizeWebsiteConfig(data.published) : clean;
      setPublishedWebsite(verified);
      setWebsiteDraft(verified);
      if (data.siteConfig) {
        setSiteConfig({ ...previousSiteConfig, ...data.siteConfig });
      }
      if (Array.isArray(data.versions)) setWebsiteVersions(data.versions);
      void refreshActivityLogs();
      return verified;
    },
    [publishedWebsite, websiteDraft, siteConfig, adminFetch, refreshActivityLogs]
  );

  const discardWebsiteDraft = useCallback(async (): Promise<WebsiteEditorConfig> => {
    const previousDraft = websiteDraft;
    const res = await adminFetch('/api/admin/website/discard', { method: 'POST' });
    if (!res.ok) {
      setWebsiteDraft(previousDraft);
      throw new Error(await formatApiError(res, 'Failed to discard website draft.'));
    }
    const data = (await res.json().catch(() => ({}))) as {
      draft?: Partial<WebsiteEditorConfig> | null;
      published?: Partial<WebsiteEditorConfig> | null;
    };
    const synced = sanitizeWebsiteConfig(data.draft || data.published || publishedWebsite);
    setWebsiteDraft(synced);
    void refreshActivityLogs();
    return synced;
  }, [publishedWebsite, websiteDraft, adminFetch, refreshActivityLogs]);

  const restoreWebsiteVersion = useCallback(
    async (versionId: string): Promise<WebsiteEditorConfig | null> => {
      const res = await adminFetch(
        `/api/admin/website/versions/${encodeURIComponent(versionId)}/restore`,
        { method: 'POST' }
      );
      if (!res.ok) throw new Error('Failed to restore website version.');
      const data = (await res.json()) as { draft?: Partial<WebsiteEditorConfig> | null };
      if (data.draft) {
        const restored = sanitizeWebsiteConfig(data.draft);
        setWebsiteDraft(restored);
        void refreshActivityLogs();
        return restored;
      }
      return null;
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveStaffMember = useCallback(
    async (member: StaffMemberItem) => {
      const id = member.id || `staff_${Date.now()}`;
      const clean = { ...member, id };
      setStaff((prev) => {
        const exists = prev.some((s) => s.id === id);
        return exists ? prev.map((s) => (s.id === id ? clean : s)) : [...prev, clean];
      });
      const res = await adminFetch(`/api/admin/staff/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) throw new Error('Failed to save staff member.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const deleteStaffMember = useCallback(
    async (staffId: string) => {
      setStaff((prev) => prev.filter((s) => s.id !== staffId));
      const res = await adminFetch(`/api/admin/staff/${encodeURIComponent(staffId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete staff member.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveWikiArticle = useCallback(
    async (article: WikiArticleItem) => {
      const id = article.id || `wiki_${Date.now()}`;
      const clean = { ...article, id };
      setWikiArticles((prev) => {
        const exists = prev.some((w) => w.id === id);
        return exists ? prev.map((w) => (w.id === id ? clean : w)) : [...prev, clean];
      });
      const res = await adminFetch(`/api/admin/wiki/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) throw new Error('Failed to save wiki article.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const deleteWikiArticle = useCallback(
    async (articleId: string) => {
      setWikiArticles((prev) => prev.filter((w) => w.id !== articleId));
      const res = await adminFetch(`/api/admin/wiki/${encodeURIComponent(articleId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete wiki article.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveRule = useCallback(
    async (rule: ServerRuleItem) => {
      const id = rule.id || `rule_${Date.now()}`;
      const clean = { ...rule, id };
      setRules((prev) => {
        const exists = prev.some((r) => r.id === id);
        return exists ? prev.map((r) => (r.id === id ? clean : r)) : [...prev, clean];
      });
      const res = await adminFetch(`/api/admin/rules/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) throw new Error('Failed to save server rule.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const deleteRule = useCallback(
    async (ruleId: string) => {
      setRules((prev) => prev.filter((r) => r.id !== ruleId));
      const res = await adminFetch(`/api/admin/rules/${encodeURIComponent(ruleId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete server rule.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const updateSupportTicket = useCallback(
    async (ticketId: string, status: TicketStatus, adminReply?: string) => {
      setServerTickets((prev) =>
        prev.map((t) =>
          t.id === ticketId
            ? { ...t, status, ...(adminReply !== undefined ? { adminReply: adminReply.trim() } : {}) }
            : t
        )
      );
      const res = await adminFetch(`/api/admin/tickets/${encodeURIComponent(ticketId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, adminReply }),
      });
      if (!res.ok) throw new Error('Failed to update support ticket.');
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveCoupon = useCallback(
    async (coupon: CouponItem) => {
      const id = coupon.id || `cpn_${sanitizeSlugId(coupon.code) || Date.now()}`;
      const clean: CouponItem = { ...coupon, id };
      setCoupons((prev) => {
        const exists = prev.some((c) => c.id === id);
        return exists ? prev.map((c) => (c.id === id ? clean : c)) : [...prev, clean];
      });
      const res = await adminFetch(`/api/admin/coupons/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) throw new Error('Failed to save promo code.');
      const data = (await res.json()) as { coupons?: CouponItem[] };
      if (Array.isArray(data.coupons)) setCoupons(data.coupons);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const deleteCoupon = useCallback(
    async (couponId: string) => {
      setCoupons((prev) => prev.filter((c) => c.id !== couponId));
      const res = await adminFetch(`/api/admin/coupons/${encodeURIComponent(couponId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete promo code.');
      const data = (await res.json()) as { coupons?: CouponItem[] };
      if (Array.isArray(data.coupons)) setCoupons(data.coupons);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const enqueueOrderDelivery = useCallback(
    async (orderId: string): Promise<number> => {
      const res = await adminFetch(`/api/admin/orders/${encodeURIComponent(orderId)}/enqueue-delivery`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Failed to enqueue in-game delivery.');
      const data = (await res.json()) as {
        createdCount?: number;
        deliveryJobs?: DeliveryQueueJob[];
        deliveryLogs?: DeliveryAttemptLog[];
      };
      if (Array.isArray(data.deliveryJobs)) setDeliveryJobs(data.deliveryJobs);
      if (Array.isArray(data.deliveryLogs)) setDeliveryLogs(data.deliveryLogs);
      void refreshActivityLogs();
      return data.createdCount || 0;
    },
    [adminFetch, refreshActivityLogs]
  );

  const markDeliveryJobDelivered = useCallback(
    async (jobId: string) => {
      const res = await adminFetch(`/api/admin/deliveries/${encodeURIComponent(jobId)}/mark-delivered`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Failed to confirm manual delivery.');
      const data = (await res.json()) as {
        deliveryJobs?: DeliveryQueueJob[];
        deliveryLogs?: DeliveryAttemptLog[];
        orders?: OrderItem[];
      };
      if (Array.isArray(data.deliveryJobs)) setDeliveryJobs(data.deliveryJobs);
      if (Array.isArray(data.deliveryLogs)) setDeliveryLogs(data.deliveryLogs);
      if (Array.isArray(data.orders)) setServerOrders(data.orders);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const retryDeliveryJob = useCallback(
    async (jobId: string) => {
      const res = await adminFetch(`/api/admin/deliveries/${encodeURIComponent(jobId)}/retry`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Failed to retry delivery job.');
      const data = (await res.json()) as {
        deliveryJobs?: DeliveryQueueJob[];
        deliveryLogs?: DeliveryAttemptLog[];
      };
      if (Array.isArray(data.deliveryJobs)) setDeliveryJobs(data.deliveryJobs);
      if (Array.isArray(data.deliveryLogs)) setDeliveryLogs(data.deliveryLogs);
    },
    [adminFetch]
  );

  const decideRefundRequest = useCallback(
    async (refundId: string, decision: 'Approved' | 'Rejected', adminNote?: string) => {
      const res = await adminFetch(`/api/admin/refunds/${encodeURIComponent(refundId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, adminNote }),
      });
      if (!res.ok) throw new Error('Failed to process refund decision.');
      const data = (await res.json()) as {
        refundRequests?: RefundRequestItem[];
        orders?: OrderItem[];
      };
      if (Array.isArray(data.refundRequests)) setServerRefunds(data.refundRequests);
      if (Array.isArray(data.orders)) setServerOrders(data.orders);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveAnnouncement = useCallback(
    async (item: AnnouncementItem) => {
      const id = item.id || `ann_${Date.now()}`;
      const clean: AnnouncementItem = { ...item, id };
      setAnnouncements((prev) => {
        const exists = prev.some((a) => a.id === id);
        return exists ? prev.map((a) => (a.id === id ? clean : a)) : [clean, ...prev];
      });
      const res = await adminFetch(`/api/admin/announcements/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) throw new Error('Failed to save announcement.');
      const data = (await res.json()) as { announcements?: AnnouncementItem[] };
      if (Array.isArray(data.announcements)) setAnnouncements(data.announcements);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const deleteAnnouncement = useCallback(
    async (id: string) => {
      setAnnouncements((prev) => prev.filter((a) => a.id !== id));
      const res = await adminFetch(`/api/admin/announcements/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete announcement.');
      const data = (await res.json()) as { announcements?: AnnouncementItem[] };
      if (Array.isArray(data.announcements)) setAnnouncements(data.announcements);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveServerEvent = useCallback(
    async (item: ServerEventItem) => {
      const id = item.id || `evt_${Date.now()}`;
      const clean: ServerEventItem = { ...item, id };
      setServerEvents((prev) => {
        const exists = prev.some((e) => e.id === id);
        return exists ? prev.map((e) => (e.id === id ? clean : e)) : [...prev, clean];
      });
      const res = await adminFetch(`/api/admin/events/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clean),
      });
      if (!res.ok) throw new Error('Failed to save server event.');
      const data = (await res.json()) as { serverEvents?: ServerEventItem[] };
      if (Array.isArray(data.serverEvents)) setServerEvents(data.serverEvents);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const deleteServerEvent = useCallback(
    async (id: string) => {
      setServerEvents((prev) => prev.filter((e) => e.id !== id));
      const res = await adminFetch(`/api/admin/events/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete server event.');
      const data = (await res.json()) as { serverEvents?: ServerEventItem[] };
      if (Array.isArray(data.serverEvents)) setServerEvents(data.serverEvents);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const saveStoreSettings = useCallback(
    async (settings: StoreRuntimeSettings) => {
      const previous = storeSettings;
      setStoreSettings(settings);
      const res = await adminFetch('/api/admin/store-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      if (!res.ok) {
        setStoreSettings(previous);
        throw new Error(await formatApiError(res, 'Failed to save store runtime settings.'));
      }
      const data = (await res.json().catch(() => ({}))) as {
        storeSettings?: StoreRuntimeSettings;
      };
      if (data.storeSettings) setStoreSettings(data.storeSettings);
      void refreshActivityLogs();
      void refreshServerStatus();
    },
    [adminFetch, refreshActivityLogs, refreshServerStatus, storeSettings]
  );

  const rotatePluginKey = useCallback(async (): Promise<string> => {
    const res = await adminFetch('/api/admin/integration/rotate-key', { method: 'POST' });
    if (!res.ok) throw new Error('Failed to generate new plugin API key.');
    const data = (await res.json()) as {
      newPlaintextKey: string;
      integrationStatus?: ServerIntegrationStatus;
    };
    if (data.integrationStatus) setIntegrationStatus(data.integrationStatus);
    void refreshActivityLogs();
    return data.newPlaintextKey;
  }, [adminFetch, refreshActivityLogs]);

  const saveRconConfig = useCallback(
    async (params: { host?: string; port?: number; password?: string }) => {
      const res = await adminFetch('/api/admin/integration/rcon', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      if (!res.ok) throw new Error('Failed to save RCON endpoint.');
      const data = (await res.json()) as { integrationStatus?: ServerIntegrationStatus };
      if (data.integrationStatus) setIntegrationStatus(data.integrationStatus);
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const exportDatabaseBackup = useCallback(async (): Promise<Record<string, unknown>> => {
    const res = await adminFetch('/api/admin/backup');
    if (!res.ok) throw new Error('Failed to export database backup.');
    return (await res.json()) as Record<string, unknown>;
  }, [adminFetch]);

  const restoreDatabaseBackup = useCallback(
    async (payload: unknown) => {
      const res = await adminFetch('/api/admin/backup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = (await res.json()) as { error?: string };
        throw new Error(errData.error || 'Backup restore failed.');
      }
      await hydratePublicOverrides();
      await hydrateServerAdminOverview();
    },
    [adminFetch, hydratePublicOverrides, hydrateServerAdminOverview]
  );

  const approveManualPayment = useCallback(
    async (orderId: string, adminNotes?: string) => {
      const note = adminNotes?.trim() || 'eSewa QR payment verified — queued for StoreBridge delivery.';
      const res = await adminFetch(`/api/admin/orders/${encodeURIComponent(orderId)}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adminNotes: note }),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || 'Failed to approve payment.');
      }
      const data = (await res.json()) as {
        deliveryJobs?: DeliveryQueueJob[];
        deliveryLogs?: DeliveryAttemptLog[];
      };
      if (Array.isArray(data.deliveryJobs)) setDeliveryJobs(data.deliveryJobs);
      if (Array.isArray(data.deliveryLogs)) setDeliveryLogs(data.deliveryLogs);
      setServerOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? { ...o, status: 'Approved', deliveryStatus: 'Queued', adminNotes: note }
            : o
        )
      );
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const rejectManualPayment = useCallback(
    async (orderId: string, reason?: string) => {
      const safeReason =
        reason?.trim() || 'Payment screenshot or transaction ID could not be verified.';
      const res = await adminFetch(`/api/admin/orders/${encodeURIComponent(orderId)}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: safeReason }),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || 'Failed to reject payment.');
      }
      setServerOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? { ...o, status: 'REJECTED', rejectionReason: safeReason, adminNotes: safeReason }
            : o
        )
      );
      void refreshActivityLogs();
    },
    [adminFetch, refreshActivityLogs]
  );

  const value: StoreContextValue = {
    authReady,
    firestoreReady: true,
    firestoreError: null,
    user,
    userProfile,
    userRole,
    adminRoleChecked,
    isAdmin,
    signInWithGoogle,
    signInWithEmail,
    registerWithEmail,
    logout,
    updateMinecraftUsername,
    adminAuthChecked,
    adminAuthStatus,
    serverAdmin,
    refreshAdminAuth,
    loginAdmin,
    logoutAdmin,
    changeAdminPassword,
    apiFetch,
    playerFetch,
    adminFetch,
    storeLoading,
    storeError,
    retryStoreLoad: hydratePublicOverrides,
    siteConfig,
    publishedWebsite,
    websiteDraft,
    websiteVersions,
    activityLogs,
    categories,
    products,
    paymentMethods,
    staff,
    wikiArticles,
    rules,
    orders,
    allUsers,
    supportTickets,
    currency,
    setCurrency,
    nprPerInrRate,
    formatPrice,
    storeSettings,
    announcements,
    serverEvents,
    recentPurchases,
    wishlistIds,
    toggleWishlist,
    compareIds,
    toggleCompareProduct,
    clearCompare,
    notifications,
    unreadNotificationCount,
    markNotificationRead,
    playerServerStats,
    submitRefundRequest,
    appliedCoupon,
    validateCouponCode,
    clearAppliedCoupon,
    coupons,
    deliveryJobs,
    deliveryLogs,
    refundRequests,
    integrationStatus,
    serverStatus,
    statusLoading,
    refreshServerStatus,
    detailProduct,
    openProductDetail,
    closeProductDetail,
    cartItems: resolvedCartItems,
    cartCount: cartSummary.itemCount,
    cartTotalInr: cartSummary.totalInr,
    isCartOpen,
    openCart,
    closeCart,
    addProductToCart,
    updateCartQty,
    removeCartProduct,
    clearCart,
    selectedProduct: resolvedSelectedProduct,
    checkoutItems: resolvedCheckoutItems,
    isCartCheckout,
    openCheckout,
    openCartCheckout,
    closeCheckout,
    submitOrder,
    submitCartOrder,
    submitSupportTicket,
    seedDatabaseDefaults,
    saveProduct,
    deleteProduct,
    saveCategory,
    deleteCategory,
    savePaymentMethod,
    updateOrderStatus,
    updateUserAccountStatus,
    saveSiteConfig,
    saveWebsiteDraft,
    publishWebsiteDraft,
    discardWebsiteDraft,
    restoreWebsiteVersion,
    refreshActivityLogs,
    saveStaffMember,
    deleteStaffMember,
    saveWikiArticle,
    deleteWikiArticle,
    saveRule,
    deleteRule,
    updateSupportTicket,
    saveCoupon,
    deleteCoupon,
    enqueueOrderDelivery,
    markDeliveryJobDelivered,
    retryDeliveryJob,
    decideRefundRequest,
    saveAnnouncement,
    deleteAnnouncement,
    saveServerEvent,
    deleteServerEvent,
    saveStoreSettings,
    rotatePluginKey,
    saveRconConfig,
    exportDatabaseBackup,
    restoreDatabaseBackup,
    approveManualPayment,
    rejectManualPayment,
  };

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreContextValue {
  const ctx = useContext(StoreContext);
  if (!ctx) {
    throw new Error('useStore must be used within a StoreProvider');
  }
  return ctx;
}
