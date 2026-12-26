import { getCollection, type CollectionEntry } from 'astro:content';

export type PageEntry = CollectionEntry<'pages'>;

export interface NavNode {
  label: string;
  href: string;
  route: string;
  children?: NavNode[];
}

export interface Breadcrumb {
  label: string;
  href?: string;
}

export function routeToHref(route: string): string {
  if (!route) return '/';
  return '/' + route.split('/').map((seg) => encodeURIComponent(seg)).join('/') + '/';
}

export function sortPages(a: PageEntry, b: PageEntry): number {
  return (a.data.order - b.data.order) || a.data.route.localeCompare(b.data.route, 'zh-CN');
}

export async function getPageIndex() {
  const all = await getCollection('pages');
  const byRoute = new Map<string, PageEntry>();
  const childrenMap = new Map<string, PageEntry[]>();

  for (const page of all) {
    byRoute.set(page.data.route, page);
  }

  for (const page of all) {
    if (!page.data.route) continue; // skip root
    const parent = page.data.parent;
    const list = childrenMap.get(parent) ?? [];
    list.push(page);
    childrenMap.set(parent, list);
  }

  for (const [, list] of childrenMap) {
    list.sort(sortPages);
  }

  // Count all descendants recursively for directory cards
  const descendantCount = (route: string): number => {
    const direct = childrenMap.get(route) ?? [];
    let count = direct.length;
    for (const child of direct) {
      count += descendantCount(child.data.route);
    }
    return count;
  };

  const getBreadcrumbs = (route: string): Breadcrumb[] => {
    const crumbs: Breadcrumb[] = [{ label: '首页', href: '/' }];
    if (!route) return crumbs;
    const parts = route.split('/');
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      const entry = byRoute.get(acc);
      const label = entry?.data.title || parts[i];
      const isLast = i === parts.length - 1;
      crumbs.push({
        label,
        href: isLast ? undefined : entry ? routeToHref(acc) : undefined,
      });
    }
    return crumbs;
  };

  const getSiblings = (page: PageEntry): { siblings: PageEntry[]; prev?: PageEntry; next?: PageEntry } => {
    if (!page.data.route) return { siblings: [] };
    const siblings = childrenMap.get(page.data.parent) ?? [];
    const idx = siblings.findIndex((s) => s.data.route === page.data.route);
    return {
      siblings,
      prev: idx > 0 ? siblings[idx - 1] : undefined,
      next: idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : undefined,
    };
  };

  return {
    all,
    byRoute,
    childrenMap,
    descendantCount,
    getBreadcrumbs,
    getSiblings,
  };
}

export const FALLBACK_NAV: NavNode[] = [
  { label: '首页', href: '/', route: '' },
  {
    label: '传承源流',
    href: routeToHref('传承源流'),
    route: '传承源流',
    children: [
      { label: '传承祖师', href: routeToHref('传承源流/传承祖师'), route: '传承源流/传承祖师' },
      { label: '法脉传承', href: routeToHref('传承源流/法脉传承'), route: '传承源流/法脉传承' },
      { label: '显教源流', href: routeToHref('传承源流/显教源流'), route: '传承源流/显教源流' },
      { label: '密教源流', href: routeToHref('传承源流/密教源流'), route: '传承源流/密教源流' },
    ],
  },
  {
    label: '八大宝库',
    href: routeToHref('八大宝库'),
    route: '八大宝库',
    children: [
      { label: '道次第文库', href: routeToHref('八大宝库/道次第文库'), route: '八大宝库/道次第文库' },
      { label: '般若文库', href: routeToHref('八大宝库/般若文库'), route: '八大宝库/般若文库' },
      { label: '净土文库', href: routeToHref('八大宝库/净土文库'), route: '八大宝库/净土文库' },
      { label: '弥勒五论', href: routeToHref('八大宝库/弥勒五论'), route: '八大宝库/弥勒五论' },
      { label: '大圆满前行', href: routeToHref('八大宝库/大圆满前行'), route: '八大宝库/大圆满前行' },
      { label: '甘露妙法', href: routeToHref('八大宝库/甘露妙法'), route: '八大宝库/甘露妙法' },
      { label: '法王著作译传', href: routeToHref('八大宝库/法王著作译传'), route: '八大宝库/法王著作译传' },
      { label: '佛经宝典系列', href: routeToHref('八大宝库/佛经宝典系列'), route: '八大宝库/佛经宝典系列' },
      { label: '金刚乘', href: routeToHref('金刚乘'), route: '金刚乘' },
    ],
  },
  {
    label: '修持法门',
    href: routeToHref('修持法门'),
    route: '修持法门',
    children: [
      { label: '法门总览', href: routeToHref('法门类'), route: '法门类' },
      { label: '一、莲师法门', href: routeToHref('法门类/一莲师法门'), route: '法门类/一莲师法门' },
      { label: '二、药师法门', href: routeToHref('法门类/二药师法门'), route: '法门类/二药师法门' },
      { label: '三、地藏法门', href: routeToHref('法门类/三地藏法门'), route: '法门类/三地藏法门' },
      { label: '四、忏悔法门', href: routeToHref('法门类/四忏悔法门'), route: '法门类/四忏悔法门' },
      { label: '五、观音法门', href: routeToHref('法门类/五观音法门'), route: '法门类/五观音法门' },
      { label: '六、文殊法门', href: routeToHref('法门类/六文殊法门'), route: '法门类/六文殊法门' },
      { label: '七、度母法门', href: routeToHref('法门类/七度母法门'), route: '法门类/七度母法门' },
      { label: '八、普贤行愿', href: routeToHref('法门类/八普贤行愿'), route: '法门类/八普贤行愿' },
      { label: '九、祈祷文', href: routeToHref('法门类/九祈祷文'), route: '法门类/九祈祷文' },
      { label: '十、传记', href: routeToHref('法门类/十传记'), route: '法门类/十传记' },
      { label: '念修法要', href: routeToHref('念修法要'), route: '念修法要' },
    ],
  },
  { label: '有声书', href: routeToHref('有声书'), route: '有声书' },
];
