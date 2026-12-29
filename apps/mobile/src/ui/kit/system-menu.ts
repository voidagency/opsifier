export interface SystemMenu {
  title?: string;
  cancel: string;
  items: readonly { label: string; destructive?: boolean; onPress: () => void }[];
}

/** The system's own list of choices, where it has one: iOS does, in `system-menu.ios.ts`. */
export const showSystemMenu: ((menu: SystemMenu) => void) | null = null;
