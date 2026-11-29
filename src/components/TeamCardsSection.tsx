'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TeamCard, defaultTeamCards } from '@/lib/homepageSettings';
import { ChevronLeft, ChevronRight, Quote, Sparkles } from 'lucide-react';

interface TeamCardsSectionProps { cards?: TeamCard[]; }
const AUTO_PLAY_MS = 4000;
const DRAG_SLOT_PX = 210;

function wrapIndex(index: number, length: number) { return ((index % length) + length) % length; }
function shortestOffset(index: number, activeIndex: number, length: number) {
  let offset = index - activeIndex;
  if (offset > length / 2) offset -= length;
  if (offset < -length / 2) offset += length;
  return offset;
}

export default function TeamCardsSection({ cards }: TeamCardsSectionProps) {
  const baseCards = useMemo(() => (Array.isArray(cards) && cards.length > 0 ? cards : defaultTeamCards), [cards]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dragOffset, setDragOffset] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(false);
  const pointerStart = useRef<number | null>(null);
  const currentIndex = baseCards.length ? wrapIndex(activeIndex, baseCards.length) : 0;
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(media.matches);
    update(); media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, []);

  const move = useCallback((direction: number) => setActiveIndex(current => wrapIndex(current + direction, baseCards.length)), [baseCards.length]);
  const selectCard = useCallback((index: number) => setActiveIndex(wrapIndex(index, baseCards.length)), [baseCards.length]);

  useEffect(() => {
    if (reducedMotion || hovered || focused || dragging || baseCards.length < 2) return;
    const timer = window.setInterval(() => move(1), AUTO_PLAY_MS);
    return () => window.clearInterval(timer);
  }, [baseCards.length, dragging, focused, hovered, move, reducedMotion]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); move(1); }
    else if (event.key === 'Home') { event.preventDefault(); setActiveIndex(0); }
    else if (event.key === 'End') { event.preventDefault(); setActiveIndex(baseCards.length - 1); }
  };
  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    pointerStart.current = event.clientX; setDragOffset(0); setDragging(true); event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (pointerStart.current !== null) setDragOffset(event.clientX - pointerStart.current);
  };
  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = pointerStart.current; pointerStart.current = null; setDragging(false);
    if (start !== null && Math.abs(event.clientX - start) >= 42) move(event.clientX > start ? -1 : 1);
    setDragOffset(0);
  };
  const handlePointerCancel = () => { pointerStart.current = null; setDragging(false); setDragOffset(0); };

  if (!baseCards.length) return null;

  return (
    <section aria-labelledby="team-cards-heading" className="relative z-10 w-full select-none" onMouseEnter={() => setHovered(true)} onMouseLeave={() => { setHovered(false); setFocused(false); }}>
      <style>{`
        .team-fan-viewport { --team-card-width: min(48vw, 185px); --team-card-height: min(73vw, 275px); --team-fan-step: 20vw; }
        .team-fan-card { width: var(--team-card-width); height: var(--team-card-height); transition: transform 860ms cubic-bezier(.18,.9,.25,1), opacity 700ms cubic-bezier(.18,.9,.25,1), filter 700ms ease, box-shadow 700ms ease; will-change: transform, opacity, filter; }
        .team-fan-card.is-dragging { transition: none; }
        .team-fan-card.is-side:hover { margin-top: -8px; }
        @media (min-width: 640px) { .team-fan-viewport { --team-card-width: clamp(145px,14vw,185px); --team-card-height: clamp(220px,25vw,280px); --team-fan-step: 19vw; } }
        @media (min-width: 1024px) { .team-fan-viewport { --team-fan-step: 20vw; } }
        @media (prefers-reduced-motion: reduce) { .team-fan-card { transition: none; } }
        .team-motto-panel { position: relative; overflow: hidden; transition: transform 220ms ease, box-shadow 220ms ease; box-shadow: 0 8px 24px -14px rgb(76 29 149 / 60%), 0 0 16px rgb(168 85 247 / 18%); }
        .team-motto-panel::before { content: ''; position: absolute; inset: -120% -45%; pointer-events: none; background: linear-gradient(105deg, transparent 39%, rgb(255 255 255 / 82%) 50%, transparent 61%); transform: translateX(-55%) rotate(8deg); animation: teamMottoShine 3.2s linear infinite; }
        .team-motto-panel::after { content: ''; position: absolute; inset: 0; pointer-events: none; border-radius: inherit; box-shadow: inset 0 0 0 1px rgb(255 255 255 / 42%), 0 0 18px rgb(139 92 246 / 24%); animation: teamMottoGlow 2.4s ease-in-out infinite alternate; }
        .team-motto-panel > span { position: relative; z-index: 1; }
        @media (hover: hover) { .team-motto-panel:hover { transform: translateY(-2px); box-shadow: 0 12px 28px -14px rgb(76 29 149 / 55%); } }
        @keyframes teamMottoShine { 0% { transform: translateX(-55%) rotate(8deg); } 100% { transform: translateX(55%) rotate(8deg); } }
        @keyframes teamMottoGlow { from { opacity: .45; } to { opacity: 1; } }
        @media (prefers-reduced-motion: reduce) { .team-motto-panel { transition: none; } .team-motto-panel::before, .team-motto-panel::after { animation: none; } }
        .team-card-running-light { position: absolute; inset: 0; z-index: 3; pointer-events: none; border-radius: inherit; padding: 2px; background: conic-gradient(from 0deg, transparent 0deg 270deg, rgb(255 255 255 / 18%) 300deg, rgb(255 255 255 / 92%) 330deg, rgb(196 181 253 / 78%) 350deg, transparent 360deg); -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask-composite: exclude; animation: teamCardLightRun 2.8s linear infinite; }
        @keyframes teamCardLightRun { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) { .team-card-running-light { animation: none; opacity: .55; } }
      `}</style>
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1.5 rounded-full border border-purple-500/20 bg-purple-500/10 px-3 py-1 text-[11px] font-black tracking-wide text-purple-700"><Sparkles className="h-3.5 w-3.5 text-purple-600" /><span id="team-cards-heading">แนะนำทีมแอดมิน</span></div>
        <span className="hidden text-[10px] font-medium text-purple-700/60 sm:inline">คลิกการ์ด หรือปัดเพื่อดูทีมงาน</span>
      </div>
      <div
        className={`team-fan-viewport relative isolate mx-auto h-[min(73vw,290px)] w-full overflow-hidden touch-pan-y outline-none sm:h-[min(25vw,290px)] ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
        role="region" aria-roledescription="carousel" aria-label="ทีมแอดมินและสตาฟ" tabIndex={0}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerUp} onPointerCancel={handlePointerCancel}
      >
        {baseCards.map((card, index) => {
          const offset = shortestOffset(index, currentIndex, baseCards.length);
          const dragProgress = dragging ? Math.max(-1, Math.min(1, dragOffset / DRAG_SLOT_PX)) : 0;
          const visualOffset = offset + dragProgress;
          const distance = Math.abs(visualOffset);
          const visible = distance <= 2.2;
          const isCenter = Math.abs(visualOffset) < 0.08;
          const isSide = visible && !isCenter;
          const y = distance <= 1 ? distance * 30 : Math.min(90, 30 + (distance - 1) * 60);
          const opacity = Math.max(0, 1 - distance * 0.24);
          // Fractional offsets let the next card travel into the center while dragging.
          const shift = visualOffset === 0 ? '0px' : `${visualOffset * 100}%`;
          const cardStyle: React.CSSProperties = { transform: `translate3d(calc(-50% + ${shift}), ${y}px, 0) rotate(${visualOffset * 12}deg) scale(1)`, opacity: visible ? opacity : 0, zIndex: Math.round(20 - distance * 2), pointerEvents: visible ? 'auto' : 'none', visibility: visible ? 'visible' : 'hidden' };
          return (
            <button key={card.id} type="button" className={`team-fan-card absolute left-1/2 top-0 overflow-hidden rounded-[24px] text-left shadow-[0_18px_36px_-18px_rgba(59,7,100,0.55)] ${isCenter ? 'ring-2 ring-white/75 shadow-[0_0_22px_rgba(255,255,255,0.28),0_18px_36px_-18px_rgba(59,7,100,0.55)]' : 'ring-1 ring-white/35'} focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-purple-600 ${isSide ? 'is-side' : ''} ${dragging ? 'is-dragging' : ''}`} style={cardStyle} aria-label={`${card.name}${card.role ? `, ${card.role}` : ''}`} aria-current={isCenter ? 'true' : undefined} onClick={() => selectCard(index)} onMouseEnter={() => setHovered(true)}>
              <img src={card.image || '/logo/logov2.webp'} alt={card.name} className={`absolute inset-0 h-full w-full object-cover ${isSide ? 'grayscale-[0.7] saturate-[1.35]' : ''}`} loading="lazy" decoding="async" draggable={false} />
              {isCenter && <span aria-hidden="true" className="team-card-running-light" />}
              <span aria-hidden="true" className={`absolute inset-0 transition-opacity duration-500 ${isSide ? 'bg-purple-900/65 mix-blend-multiply' : 'bg-transparent'}`} />
              <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-[#160b35]/95 via-[#24104d]/55 to-transparent" />
              {isCenter && <span className="absolute inset-x-0 bottom-0 z-10 p-3 text-white sm:p-4"><span className="block rounded-2xl bg-[#160b35]/58 px-3 py-2.5 backdrop-blur-[3px]"><span className="block text-sm font-black leading-tight drop-shadow sm:text-base">{card.name}</span>{card.role && <span className="mt-1 block text-[11px] font-bold text-purple-100 sm:text-xs">{card.role}</span>}</span></span>}
            </button>
          );
        })}
      </div>
      <div className="relative mt-3 flex min-h-10 items-center justify-center px-11">
        <button type="button" onClick={() => move(-1)} aria-label="ดูสมาชิกก่อนหน้า" className="absolute left-1 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-purple-300/70 bg-[#f5f0ff]/90 text-purple-700 shadow-sm transition hover:-translate-y-[calc(50%+2px)] hover:bg-[#ebe3ff] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-600"><ChevronLeft className="h-4 w-4" /></button>
        <p className="team-motto-panel flex w-fit max-w-[min(78vw,620px)] items-center justify-center rounded-2xl border border-purple-300/75 bg-gradient-to-r from-[#e9ddff]/95 via-[#f0e7ff]/95 to-[#f8dfff]/90 px-4 py-2.5 text-center text-[11px] font-bold leading-relaxed text-purple-950 shadow-[0_8px_24px_-14px_rgba(76,29,149,0.55)] backdrop-blur-md sm:px-5" aria-live="polite"><span className="line-clamp-3"><Quote aria-hidden="true" className="mr-1 inline h-3.5 w-3.5 shrink-0 fill-purple-600 text-purple-600" />{baseCards[currentIndex]?.motto || 'ทีมงานพร้อมดูแลทุกการเดินทาง'}</span></p>
        <button type="button" onClick={() => move(1)} aria-label="ดูสมาชิกถัดไป" className="absolute right-1 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-purple-300/70 bg-[#f5f0ff]/90 text-purple-700 shadow-sm transition hover:-translate-y-[calc(50%+2px)] hover:bg-[#ebe3ff] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-600"><ChevronRight className="h-4 w-4" /></button>
      </div>
    </section>
  );
}
