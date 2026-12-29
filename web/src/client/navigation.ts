export const adminPages = [
  'overview',
  'users',
  'rooms',
  'reports',
  'federation',
  'facade',
  'backups',
  'logs',
  'settings',
] as const;

export type AdminPage = typeof adminPages[number];
export type AdminRoute = {
  page: AdminPage;
  section?: string;
  filter?: 'pending';
};
