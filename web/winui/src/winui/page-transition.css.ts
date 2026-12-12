// WinUI 3 page transitions drawn over leaving and arriving frames stacked in
// one grid cell: EntranceNavigationTransitionInfo (top-level NavigationView
// page refresh) and SlideNavigationTransitionInfo (horizontal FromRight / back).
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/phone/lib/ThemeTransitions.cpp#L1543-L1594
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/phone/lib/ThemeTransitions.cpp#L3141-L3247

// The leave-leg animation names that own how long each outgoing frame stays
// mounted: web/app/src/components/page-frames.tsx drops a leaving frame when
// its own leave animation finishes.
export const PAGE_LEAVE_ANIMATION = 'floway-page-leave';
export const SLIDE_FORWARD_LEAVE_ANIMATION = 'floway-slide-forward-leave';
export const SLIDE_BACK_LEAVE_ANIMATION = 'floway-slide-back-leave';

export const PAGE_LEAVE_ANIMATIONS = new Set<string>([
  PAGE_LEAVE_ANIMATION,
  SLIDE_FORWARD_LEAVE_ANIMATION,
  SLIDE_BACK_LEAVE_ANIMATION,
]);

export const pageTransitionCss = `
  /* EntranceNavigationTransitionInfo: strictly sequential so the entering
     animation fills forwards and incoming opacity flips discretely at 150ms. */
  .floway-page-leaving {
    animation: ${PAGE_LEAVE_ANIMATION} var(--winui-page-leave-duration)
      var(--winui-page-leave-easing) forwards;
    pointer-events: none;
  }
  .floway-page-entering {
    animation: floway-page-enter var(--winui-page-enter-duration)
      var(--winui-page-enter-easing) var(--winui-page-leave-duration) forwards;
    opacity: 0;
  }
  @keyframes ${PAGE_LEAVE_ANIMATION} { to { opacity: 0; } }
  @keyframes floway-page-enter {
    from { opacity: 1; translate: 0 var(--winui-page-enter-offset); }
    to { opacity: 1; translate: none; }
  }

  /* SlideNavigationTransitionInfo (FromRight): sequential 150ms leave and
     300ms enter with discrete opacity swap at 150ms. Forward slides the
     leaving frame -150px and enters from +200px; back reverses the offsets
     (+200px out, -150px in) per ThemeTransitions.cpp#L1543-L1594. */
  .floway-page-slide-forward-leaving {
    animation: ${SLIDE_FORWARD_LEAVE_ANIMATION} var(--winui-slide-leave-duration)
      var(--winui-slide-leave-easing) forwards;
    pointer-events: none;
  }
  .floway-page-slide-forward-entering {
    animation: floway-slide-forward-enter var(--winui-slide-enter-duration)
      var(--winui-slide-enter-easing) var(--winui-slide-leave-duration) forwards;
    opacity: 0;
  }
  .floway-page-slide-back-leaving {
    animation: ${SLIDE_BACK_LEAVE_ANIMATION} var(--winui-slide-leave-duration)
      var(--winui-slide-leave-easing) forwards;
    pointer-events: none;
  }
  .floway-page-slide-back-entering {
    animation: floway-slide-back-enter var(--winui-slide-enter-duration)
      var(--winui-slide-enter-easing) var(--winui-slide-leave-duration) forwards;
    opacity: 0;
  }
  @keyframes ${SLIDE_FORWARD_LEAVE_ANIMATION} {
    0% { opacity: 1; translate: 0 0; }
    99.9% { opacity: 1; translate: calc(-1 * var(--winui-slide-exit-offset)) 0; }
    100% { opacity: 0; translate: calc(-1 * var(--winui-slide-exit-offset)) 0; }
  }
  @keyframes floway-slide-forward-enter {
    from { opacity: 1; translate: var(--winui-slide-enter-offset) 0; }
    to { opacity: 1; translate: none; }
  }
  @keyframes ${SLIDE_BACK_LEAVE_ANIMATION} {
    0% { opacity: 1; translate: 0 0; }
    99.9% { opacity: 1; translate: var(--winui-slide-enter-offset) 0; }
    100% { opacity: 0; translate: var(--winui-slide-enter-offset) 0; }
  }
  @keyframes floway-slide-back-enter {
    from { opacity: 1; translate: calc(-1 * var(--winui-slide-exit-offset)) 0; }
    to { opacity: 1; translate: none; }
  }

  /* Only the resting position is stated here; web/app/src/routes/dashboard.tsx starts
     the reload entrance on the element, because a CSS animation takes its start
     time from the frame its style was recalculated in rather than the frame it
     is first painted in -- this frame is recalculated mid-hydration, so 84ms of
     its 300 had already run by the time it reached the screen. That script also
     adds this class, so nothing holds the frame down unless the thing that
     lifts it already exists, and the animation's forwards fill outranks this
     declaration afterwards. */
  .floway-page-entrance {
    translate: 0 var(--winui-page-enter-offset);
  }

  /* All legs are clamped rather than dropped so every pair still runs in order
     and still fires animationend; the reload entrance is skipped instead,
     because script starts it and script can ask.
     https://github.com/w3c/wcag/blob/900ea026b967bc306a2cdbe0c586330a508d6759/guidelines/terms/21/motion-animation.html#L3-L4 */
  @media (prefers-reduced-motion: reduce) {
    .floway-page-leaving,
    .floway-page-slide-forward-leaving,
    .floway-page-slide-back-leaving {
      animation-duration: 0.01ms;
    }
    .floway-page-entering,
    .floway-page-slide-forward-entering,
    .floway-page-slide-back-entering {
      animation-delay: 0.01ms;
      animation-duration: 0.01ms;
    }
  }
`;
