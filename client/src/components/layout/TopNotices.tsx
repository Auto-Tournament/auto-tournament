import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Box } from '@mui/material';
import { TOP_NOTICES_HEIGHT_VAR } from '../../constants/navBar';

/**
 * The notices above every page (viewing as another player, the license, the
 * site's address, Discord). They stay at the top of the window together while
 * the page scrolls, and the top bar sticks right below them: its `top` counts
 * in their height (`NAV_STICKY_TOP`).
 */
export function TopNotices({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const root = document.documentElement;
    const apply = () => root.style.setProperty(TOP_NOTICES_HEIGHT_VAR, `${node.offsetHeight}px`);
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(node);
    return () => {
      observer.disconnect();
      root.style.removeProperty(TOP_NOTICES_HEIGHT_VAR);
    };
  }, []);

  return (
    <Box
      ref={ref}
      data-testid="top-notices"
      // Above the top bar and the admin drawer, below dialogs.
      sx={{ position: 'sticky', top: 0, zIndex: (theme) => theme.zIndex.drawer + 2 }}
    >
      {children}
    </Box>
  );
}
