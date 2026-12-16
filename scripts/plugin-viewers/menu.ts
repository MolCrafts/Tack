// Context menu positioning and keyboard navigation. Bundled by build.mjs.
export function menuOffset(pointer: number, extent: number, viewport: number) {
  const origin = pointer + extent <= viewport ? pointer : pointer - extent;
  return Math.max(0, Math.min(origin, viewport - extent));
}

export function menuKey(key: string, index: number, count: number) {
  switch (key) {
    case "ArrowDown": return (index + 1) % count;
    case "ArrowUp": return (index + count - 1) % count;
    case "Home": return 0;
    case "End": return count - 1;
    case "Escape":
    case "Tab": return "close";
  }
}
