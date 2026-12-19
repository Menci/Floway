import type { ShouldRevalidateFunctionArgs } from 'react-router';

// Position within a page -- tab, model, range, hidden series -- is kept in the search, and every write is a
// navigation. These loaders read the search only to seed first paint, so the default would refetch on every tab click.
export const revalidateOnPathnameChange = ({ currentUrl, defaultShouldRevalidate, nextUrl }: ShouldRevalidateFunctionArgs) =>
  currentUrl.pathname === nextUrl.pathname ? false : defaultShouldRevalidate;

const isInsideSection = (pathname: string, root: string): boolean =>
  pathname === root || pathname.startsWith(`${root}/`);

// Navigating between a section's list and detail subpages reuses the section
// store instead of refetching on every subpage transition, while leaving the
// section and returning later runs a fresh load.
export const revalidateOutsideSection = (root: string) => ({
  currentUrl,
  defaultShouldRevalidate,
  nextUrl,
}: ShouldRevalidateFunctionArgs): boolean =>
  isInsideSection(currentUrl.pathname, root) && isInsideSection(nextUrl.pathname, root)
    ? false
    : defaultShouldRevalidate;
