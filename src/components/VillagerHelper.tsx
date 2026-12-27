import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';

const guide = [
  { title: 'Welcome to Skyverse!', text: 'Hrrmm! Welcome, adventurer. I am your Skyverse guide. I can show you around the website and help you get started.', action: 'Show me around', href: '/' },
  { title: 'Create your account', text: 'First, create your Skyverse account so you can manage your profile and keep track of your purchases.', action: 'Open registration', href: '/register' },
  { title: 'Explore the store', text: 'Looking for ranks or perks? Visit the store, choose an item, and follow the checkout instructions.', action: 'Visit the store', href: '/store' },
  { title: 'Connect with the community', text: 'Join our Discord to get support, read announcements, and meet other Skyverse players.', action: 'Open support', href: '/support' },
  { title: 'You are ready!', text: 'That is everything for now. If you need help later, click me anytime. Happy crafting!', action: 'Finish guide', href: '/' },
];

function VillagerAvatar() {
  return (
    <svg viewBox="0 0 96 112" role="img" aria-label="Minecraft-style villager guide" className="h-[92px] w-[80px] drop-shadow-[0_8px_12px_rgba(0,0,0,.45)]">
      <ellipse cx="48" cy="105" rx="29" ry="5" fill="#000" opacity=".3" />
      <path d="M24 65h48v35H24z" fill="#806044" stroke="#38291f" strokeWidth="3"/>
      <path d="M32 65v35M64 65v35" stroke="#b48b5d" strokeWidth="4"/>
      <path d="M20 24h56v43H20z" fill="#b98561" stroke="#493326" strokeWidth="3"/>
      <path d="M16 36h64v12H16z" fill="#d2a17c" stroke="#493326" strokeWidth="3"/>
      <path d="M28 16h40v10H28z" fill="#b98561" stroke="#493326" strokeWidth="3"/>
      <path d="M37 40h8v7h-8zM53 40h8v7h-8z" fill="#3a2b24"/>
      <path d="M43 53h10v5H43z" fill="#6f4034"/>
      <path d="M43 47h10v6H43z" fill="#d8b18d"/>
      <path d="M39 50h18" stroke="#493326" strokeWidth="3" strokeLinecap="round"/>
      <path d="M42 47h12" stroke="#493326" strokeWidth="2"/>
      <path d="M38 57h20" stroke="#493326" strokeWidth="4" strokeLinecap="round"/>
      <path d="M24 68h48" stroke="#493326" strokeWidth="3"/>
      <path d="M28 100v5h15v-5M53 100v5h15v-5" fill="#493326"/>
    </svg>
  );
}

export function VillagerHelper() {
  const location = useLocation();
  const [visible, setVisible] = useState(false);
  const [step, setStep] = useState(0);
  const [soundOn, setSoundOn] = useState(true);
  const [hasStarted, setHasStarted] = useState(false);

  useEffect(() => {
    if (location.pathname.startsWith('/admin')) return;
    const seen = window.localStorage.getItem('skyverse-villager-seen');
    if (!seen) {
      const timer = window.setTimeout(() => setVisible(true), 1400);
      return () => window.clearTimeout(timer);
    }
  }, [location.pathname]);

  useEffect(() => () => {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }, []);

  if (location.pathname.startsWith('/admin')) return null;

  const current = guide[step];

  const speak = (text: string) => {
    if (!soundOn || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.rate = 0.88;
    utterance.pitch = 0.78;
    window.speechSynthesis.speak(utterance);
  };

  const openGuide = () => {
    setVisible(true);
    setHasStarted(true);
    window.localStorage.setItem('skyverse-villager-seen', '1');
    speak(current.text);
  };

  const next = () => {
    const nextStep = Math.min(step + 1, guide.length - 1);
    setStep(nextStep);
    setHasStarted(true);
    speak(guide[nextStep].text);
  };

  const close = () => {
    setVisible(false);
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  };

  return (
    <div className="fixed bottom-4 right-3 z-[80] flex max-w-[min(360px,calc(100vw-24px))] flex-col items-end gap-2 sm:bottom-6 sm:right-6" aria-live="polite">
      {visible && (
        <section className="w-full overflow-hidden rounded-2xl border border-violet-400/40 bg-[#101225]/95 text-slate-100 shadow-[0_18px_60px_rgba(0,0,0,.55)] backdrop-blur-xl">
          <div className="flex items-center justify-between border-b border-violet-300/15 bg-violet-500/10 px-4 py-3">
            <div>
              <p className="text-xs font-bold uppercase tracking-[.18em] text-violet-300">Skyverse Guide</p>
              <p className="text-sm font-semibold text-white">{current.title}</p>
            </div>
            <button onClick={close} aria-label="Close villager guide" className="rounded-lg px-2 py-1 text-slate-400 hover:bg-white/10 hover:text-white">✕</button>
          </div>
          <div className="p-4">
            <p className="text-sm leading-6 text-slate-200">{current.text}</p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Link to={current.href} onClick={() => { if (step === guide.length - 1) close(); }} className="rounded-lg bg-violet-600 px-3 py-2 text-xs font-bold text-white transition hover:bg-violet-500">{current.action}</Link>
              {step < guide.length - 1 && <button onClick={next} className="rounded-lg border border-white/15 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-white/10">Next →</button>}
              <button onClick={() => { setSoundOn(!soundOn); if (soundOn && 'speechSynthesis' in window) window.speechSynthesis.cancel(); else speak(current.text); }} aria-label={soundOn ? 'Mute villager voice' : 'Enable villager voice'} className="ml-auto rounded-lg border border-white/15 px-3 py-2 text-xs text-slate-200 hover:bg-white/10">{soundOn ? '🔊 Voice on' : '🔇 Voice off'}</button>
            </div>
            <p className="mt-3 text-[10px] text-slate-500">Guide {step + 1} of {guide.length} · You can reopen me anytime.</p>
          </div>
        </section>
      )}
      <button onClick={visible ? close : openGuide} className="group flex items-end gap-2 rounded-2xl border border-violet-400/30 bg-[#17172b]/90 px-2 pb-1 pt-1 shadow-[0_8px_30px_rgba(0,0,0,.4)] transition hover:-translate-y-1 hover:border-violet-300/70" aria-label="Open Skyverse villager helper">
        <VillagerAvatar />
        <span className="mb-3 rounded-lg bg-violet-600 px-2 py-1 text-[10px] font-bold text-white shadow-lg">{visible ? 'Need help?' : 'Guide me!'}</span>
      </button>
    </div>
  );
}
