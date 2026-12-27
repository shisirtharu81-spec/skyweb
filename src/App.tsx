
import React from 'react';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom';
import { motion } from 'motion/react';

import { ErrorBoundary } from './components/ErrorBoundary';
import { StoreProvider, useStore } from './context/StoreContext';
import { ToastProvider } from './components/ToastProvider';
import { LoadingScreen } from './components/LoadingScreen';
import { CustomCursor } from './components/CustomCursor';
import { Navbar } from './components/Navbar';
import { Footer } from './components/Footer';
import { CartDrawer } from './components/CartDrawer';
import { ProductDetailModal } from './components/ProductDetailModal';
import { PurchaseModal } from './components/PurchaseModal';
import { PlayerAvatar3D } from './components/PlayerAvatar3D';

import { HomePage } from './pages/HomePage';
import { StorePage } from './pages/StorePage';
import { ProductDetailPage } from './pages/ProductDetailPage';
import { WikiPage } from './pages/WikiPage';
import { StaffPage } from './pages/StaffPage';
import { RulesPage } from './pages/RulesPage';
import { SupportPage } from './pages/SupportPage';
import { AuthPage } from './pages/AuthPages';
import { DashboardPage, OrderHistoryPage } from './pages/AccountPages';
import { AdminLoginPage } from './pages/AdminLoginPage';
import { AdminDashboard } from './pages/AdminDashboard';
import { EsewaResultPage } from './pages/EsewaResultPage';

import {
  AdminLoginRoute,
  AdminRoute,
  ProtectedRoute
} from './components/RouteGuards';

function AnimatedRouteShell() {
  const location = useLocation();

  return (
    <motion.div
      key={location.pathname}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
      className="flex-1"
    >
      <Routes location={location}>
        <Route path="/" element={<HomePage />} />

        {/* Store listing */}
        <Route path="/store" element={<StorePage />} />

        {/* FIX: Dynamic product detail route */}
        <Route
          path="/store/:productId"
          element={<ProductDetailPage />}
        />

        <Route path="/wiki" element={<WikiPage />} />
        <Route path="/staff" element={<StaffPage />} />
        <Route path="/rules" element={<RulesPage />} />
        <Route path="/support" element={<SupportPage />} />

        {/* Authentication */}
        <Route
          path="/login"
          element={<AuthPage mode="login" />}
        />

        <Route
          path="/register"
          element={<AuthPage mode="register" />}
        />

        {/* Protected account pages */}
        <Route
          path="/dashboard"
          element={
            <ProtectedRoute>
              <DashboardPage />
            </ProtectedRoute>
          }
        />

        <Route
          path="/orders"
          element={
            <ProtectedRoute>
              <OrderHistoryPage />
            </ProtectedRoute>
          }
        />

        {/* Admin routes */}
        <Route
          path="/admin/login"
          element={
            <AdminLoginRoute>
              <AdminLoginPage />
            </AdminLoginRoute>
          }
        />

        <Route
          path="/admin"
          element={
            <AdminRoute>
              <AdminDashboard />
            </AdminRoute>
          }
        />

        {/* eSewa payment result pages */}
        <Route
          path="/payment/esewa/success"
          element={<EsewaResultPage outcome="success" />}
        />
        <Route
          path="/payment/esewa/failure"
          element={<EsewaResultPage outcome="failure" />}
        />
      </Routes>
    </motion.div>
  );
}

function ThemedAppShell() {
  const {
    publishedWebsite,
    storeError,
    retryStoreLoad,
    isCartOpen,
    selectedProduct,
    checkoutItems,
  } = useStore();
  const location = useLocation();

  const isAdminPanelRoute =
    location.pathname.startsWith('/admin') &&
    location.pathname !== '/admin/login';

  const isOverlayOpen =
    isCartOpen || Boolean(selectedProduct) || checkoutItems.length > 0;

  const showFloatingAvatar =
    !isAdminPanelRoute &&
    !location.pathname.startsWith('/admin') &&
    location.pathname !== '/dashboard' &&
    location.pathname !== '/login' &&
    location.pathname !== '/register' &&
    !isOverlayOpen;

  const theme = publishedWebsite.theme;

  const themeStyle = isAdminPanelRoute
    ? undefined
    : ({
        '--volex-bg': theme.backgroundColor,
        '--volex-primary': theme.primaryColor,
        '--volex-secondary': theme.secondaryColor,
        '--volex-btn': theme.buttonColor,
        '--volex-border': theme.borderColor,
        '--volex-glow': String(
          (theme.glowIntensity ?? 75) / 100
        ),
        '--font-display':
          "'Monocraft', 'JetBrains Mono', ui-monospace, monospace",
        '--font-body':
          "'Monocraft', 'JetBrains Mono', ui-monospace, monospace",
        backgroundColor: theme.backgroundColor,
      } as React.CSSProperties);

  const storeBg = !isAdminPanelRoute
    ? publishedWebsite.backgrounds?.storeBgUrl
    : '';

  return (
    <div
      style={themeStyle}
      className={`min-h-screen flex flex-col bg-[#060714] text-slate-100 relative ${
        !isAdminPanelRoute && !theme.animationsEnabled
          ? 'volex-no-animations'
          : ''
      }`}
    >
      {storeBg ? (
        <div
          className="fixed inset-0 pointer-events-none opacity-15 bg-cover bg-center"
          style={{
            backgroundImage: `url(${storeBg})`,
          }}
          aria-hidden="true"
        />
      ) : null}

      {/* Ambient background */}
      <div
        className="fixed inset-0 pointer-events-none"
        style={{
          background: isAdminPanelRoute
            ? 'radial-gradient(ellipse at top, rgba(124,58,237,0.14), transparent 55%)'
            : `radial-gradient(ellipse at top, color-mix(in srgb, ${theme.primaryColor} 18%, transparent), transparent 55%)`,
        }}
        aria-hidden="true"
      />

      <div className="relative z-10 flex-1 flex flex-col">
        {!isAdminPanelRoute && <Navbar />}

        {storeError && (
          <div
            role="alert"
            className="mx-auto mt-3 w-[calc(100%-2rem)] max-w-5xl rounded-xl border border-amber-500/40 bg-amber-950/70 px-4 py-3 text-sm text-amber-100 backdrop-blur flex flex-wrap items-center justify-between gap-3"
          >
            <span>{storeError}</span>
            <button
              type="button"
              onClick={() => void retryStoreLoad()}
              className="rounded-lg border border-amber-400/50 bg-amber-500/20 px-3 py-1 text-xs font-semibold text-amber-100 hover:bg-amber-500/30 transition"
            >
              Retry
            </button>
          </div>
        )}

        <AnimatedRouteShell />

        {!isAdminPanelRoute && <Footer />}
      </div>

      {showFloatingAvatar && <PlayerAvatar3D variant="compact" />}
      <CartDrawer />
      <ProductDetailModal />
      <PurchaseModal />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <StoreProvider>
        <ToastProvider>
          <BrowserRouter>
            <LoadingScreen />
            <CustomCursor />
            <ThemedAppShell />
          </BrowserRouter>
        </ToastProvider>
      </StoreProvider>
    </ErrorBoundary>
  );
}
