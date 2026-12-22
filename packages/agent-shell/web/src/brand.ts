/**
 * 渲染进程品牌单一真源。品牌文案在 web 构建时由产品 vite 配置注入
 * （VITE_BRAND_* define：product.json brand 优先，其次激活包 pack.json
 * brand，3.1）；logo 资产由激活包的 web 模块在注册时经
 * setBrandLogoUrl() 注入（资产静态 import 在包内，只进本产品 bundle）。
 * 未注入时一律回落到 shell 默认（Steerable Shell：方形标 + 横版字标）。
 * 主进程侧对应物见 src/brand.ts。
 */
import shellMarkUrl from '@/assets/logo-steerable-mark.png';
import shellWordmarkUrl from '@/assets/logo-steerable-wordmark.png';
import shellWordmarkDarkUrl from '@/assets/logo-steerable-wordmark-dark.png';

/** 当前构建的 flavor（开放字符串，0.3g 起不再是二值联合）。 */
export const APP_FLAVOR: string = import.meta.env.VITE_APP_FLAVOR ?? 'generic';

export const LOCAL_ASSISTANT_AGENT_ID = 'local-assistant';

export const BRAND_NAME: string = import.meta.env.VITE_BRAND_NAME ?? 'Steerable Shell';

/**
 * 品牌锁头标题。产品/包可在 brand.title 注入；空字符串表示不配标题，
 * 侧栏只按原比例显示 logo。未 define 时回落 displayName，避免旧
 * vite.base.js 漏注入时露出壳默认名。
 */
export const BRAND_TITLE: string =
  import.meta.env.VITE_BRAND_TITLE ?? import.meta.env.VITE_BRAND_NAME ?? 'Steerable Shell';

/**
 * 新对话落地页 / 空会话首屏的副文案。产品/包在 brand.homeHint 注入；
 * 空字符串表示不显示这句。未 define 时用这句默认。
 */
export const BRAND_HOME_HINT: string =
  import.meta.env.VITE_BRAND_HOME_HINT ?? 'Type a message to start a new chat.';

/**
 * 首启是否先显示模型配置页。中性 shell 为 true；产品注入自己的品牌后
 * 缺省为 false，产品自带首启流程或已预置模型时保持原样。
 */
export const BRAND_FIRST_RUN: boolean = import.meta.env.VITE_BRAND_FIRST_RUN === 'true';

/** shell 默认方形标，用于 favicon。包只注册一枚 logo 时与字标相同。 */
let brandMarkUrl: string = shellMarkUrl;

/** shell 默认横版字标，用于空对话首屏。包品牌 logo 由包 web 模块注册覆盖。 */
let brandLogoUrl: string = shellWordmarkUrl;

/** 产品显式注册的深色模式首页字标；未注册时 shell 默认使用深色横版字标，产品覆盖主 logo 后默认复用主 logo。 */
let brandLogoDarkUrl: string | null = null;

/** 侧栏锁头。未单独注册时与方形标相同。 */
let brandLockupUrl: string | null = null;

/** 侧栏深色锁头。未单独注册时跟随侧栏锁头或方形标。 */
let brandLockupDarkUrl: string | null = null;

/** 无标题侧栏 logo 的高度。未设置时用 BrandLockup 的默认 h-6。 */
let brandLockupHeight: string | null = null;

/** 侧栏品牌副文案（如律所合规声明），单独一行紧贴主字标下方渲染，避免塞进位图缩放后模糊或把主标撑得过高。 */
let brandLockupSubtitle: string | null = null;

/** 侧栏最小宽度。未设置时用布局默认值。 */
let brandSidebarMinWidth: number | null = null;

/**
 * 注册产品品牌 logo（包的 register*Renderer() 在 bootstrap 前调用）。
 * 重复注册抛错（组装期笔误，fail fast——与 node 侧 setProductBrand 同语义）。
 * 包只提供一枚图时，方形标、侧栏和字标都用它。
 */
export function setBrandLogoUrl(url: string): void {
  if (brandLogoUrl !== shellWordmarkUrl && brandLogoUrl !== url) {
    throw new Error('[brand] logo already set');
  }
  brandLogoUrl = url;
  brandMarkUrl = url;
}

/**
 * 注册深色模式下的产品首页字标。未注册时，中性 shell 自动使用浅色字深色版字标，
 * 已调用 setBrandLogoUrl 的产品则默认复用其主 logo。
 * 重复注册不同地址抛错。
 */
export function setBrandLogoDarkUrl(url: string): void {
  if (brandLogoDarkUrl !== null && brandLogoDarkUrl !== url) {
    throw new Error('[brand] dark logo already set');
  }
  brandLogoDarkUrl = url;
}

/**
 * 侧栏单独用另一张 logo。首页字标仍是 setBrandLogoUrl 注册的那张。
 * 重复注册不同地址抛错。
 */
export function setBrandLockupUrl(url: string): void {
  if (brandLockupUrl !== null && brandLockupUrl !== url) {
    throw new Error('[brand] lockup already set');
  }
  brandLockupUrl = url;
}

/**
 * 注册深色模式下的侧栏锁头图。重复注册不同地址抛错。
 */
export function setBrandLockupDarkUrl(url: string): void {
  if (brandLockupDarkUrl !== null && brandLockupDarkUrl !== url) {
    throw new Error('[brand] dark lockup already set');
  }
  brandLockupDarkUrl = url;
}

/** 深色模式侧栏锁头图。未单独注册时跟随侧栏锁头或深色主 logo / 方形标。 */
export function getBrandLockupDarkUrl(): string {
  if (brandLockupDarkUrl !== null) return brandLockupDarkUrl;
  if (brandLockupUrl !== null) return brandLockupUrl;
  if (brandLogoDarkUrl !== null) return brandLogoDarkUrl;
  return brandMarkUrl;
}

/** 侧栏锁头图。没有单独注册时与方形标相同；传 `dark = true` 时返回深色变体。 */
export function getBrandLockupUrl(dark = false): string {
  if (dark) return getBrandLockupDarkUrl();
  return brandLockupUrl ?? brandMarkUrl;
}

/**
 * 无标题时侧栏 logo 的 CSS 高度。只影响侧栏，首页字标尺寸不变。
 * 重复注册不同高度抛错。
 */
export function setBrandLockupHeight(height: string): void {
  if (brandLockupHeight !== null && brandLockupHeight !== height) {
    throw new Error('[brand] lockup height already set');
  }
  brandLockupHeight = height;
}

/** 无标题侧栏 logo 高度。没有注册时返回 null，锁头用默认 h-6。 */
export function getBrandLockupHeight(): string | null {
  return brandLockupHeight;
}

/**
 * 侧栏锁头下方的独立副文案。使用原生字体渲染，保证小字号清晰度并控制顶栏总高。
 * 重复注册不同文案抛错。
 */
export function setBrandLockupSubtitle(subtitle: string): void {
  if (brandLockupSubtitle !== null && brandLockupSubtitle !== subtitle) {
    throw new Error('[brand] lockup subtitle already set');
  }
  brandLockupSubtitle = subtitle;
}

/** 侧栏锁头副文案。未注册时返回 null。 */
export function getBrandLockupSubtitle(): string | null {
  return brandLockupSubtitle;
}

/**
 * 侧栏最小宽度。给横版字标留出按高度缩放后的宽度。
 * 重复注册不同宽度抛错。
 */
export function setBrandSidebarMinWidth(px: number): void {
  if (brandSidebarMinWidth !== null && brandSidebarMinWidth !== px) {
    throw new Error('[brand] sidebar min width already set');
  }
  brandSidebarMinWidth = px;
}

/** 侧栏最小宽度。没有注册时返回 null。 */
export function getBrandSidebarMinWidth(): number | null {
  return brandSidebarMinWidth;
}

/** 关于页里的底层框架介绍。未注册的产品不显示这一节。 */
export interface BrandFrameworkCredit {
  /** 框架显示名。 */
  name: string;
  /** 框架官网，关于页做成外链。 */
  url: string;
  /** 一句英文介绍。关于页经 t() 显示，产品语言包提供译文。 */
  summary: string;
}

let brandFramework: BrandFrameworkCredit | null = null;

/**
 * 注册关于页的底层框架介绍。重复注册不同内容抛错。
 */
export function setBrandFramework(credit: BrandFrameworkCredit): void {
  if (
    brandFramework !== null &&
    (brandFramework.name !== credit.name ||
      brandFramework.url !== credit.url ||
      brandFramework.summary !== credit.summary)
  ) {
    throw new Error('[brand] framework already set');
  }
  brandFramework = credit;
}

/** 关于页的底层框架介绍。没有注册时返回 null。 */
export function getBrandFramework(): BrandFrameworkCredit | null {
  return brandFramework;
}

/** 深色模式下的当前产品品牌字标。 */
export function getBrandLogoDarkUrl(): string {
  if (brandLogoDarkUrl !== null) return brandLogoDarkUrl;
  return brandLogoUrl === shellWordmarkUrl ? shellWordmarkDarkUrl : brandLogoUrl;
}

/** 当前产品品牌字标（bootstrap 之后读取——包的注册已完成）；传 `dark = true` 时返回深色变体。 */
export function getBrandLogoUrl(dark = false): string {
  return dark ? getBrandLogoDarkUrl() : brandLogoUrl;
}

/** 当前产品方形标。shell 默认是彩色 S；包覆盖后与字标相同。 */
export function getBrandMarkUrl(): string {
  return brandMarkUrl;
}

/** 首页 / 新对话未选手动专家时绑定的内置智能体（包品牌可覆盖）。 */
export const DEFAULT_AGENT_ID: string =
  import.meta.env.VITE_DEFAULT_AGENT_ID ?? LOCAL_ASSISTANT_AGENT_ID;

/**
 * 从当前可见专家目录里挑默认 id：优先当前构建的默认智能体（包品牌经
 * VITE_DEFAULT_AGENT_ID 注入），缺席则退回列表第一项。
 */
export function pickDefaultAgentId(agents: ReadonlyArray<{ id: string }>): string | null {
  if (agents.length === 0) return null;
  return agents.some((agent) => agent.id === DEFAULT_AGENT_ID) ? DEFAULT_AGENT_ID : agents[0].id;
}
