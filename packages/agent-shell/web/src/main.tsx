import { StrictMode, lazy, Suspense, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createHashRouter, RouterProvider } from 'react-router-dom';
import { AppShell } from './AppShell';
import { I18nProvider, configureI18n, getLocale, notifyHostLocale } from './i18n';
import { AgentLayout } from './layouts/AgentLayout';
import { AgentPage } from './pages/AgentPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';
import { getPackRoutes } from './packs/registry';
import { BRAND_FIRST_RUN, getBrandMarkUrl, BRAND_NAME } from './brand';
import { getAppShellGate } from './auth/gate';
import { restoreAppearancePreferences } from './lib/appearance-restore';
import { installAppearancePreferences } from './lib/appearance-preferences';
import { installHostPaste } from './lib/host-paste';
import './styles/index.css';

// 浏览器 dev mock 的安装在 bootstrap() 开头（动态 import + DEV 门）。

// Dev-only preview harness. Lazy-loaded behind `import.meta.env.DEV` so the
// chunk vanishes from production builds entirely — Rollup tree-shakes the
// dynamic import when the condition is statically `false`. The route itself
// is also conditionally registered; in prod a stray `#/preview/chat` URL
// falls through to react-router's default "no match" handling (the layout
// outlet just renders nothing).
const ChatPanelPreviewPage = import.meta.env.DEV
  ? lazy(() => import('./pages/ChatPanelPreviewPage'))
  : null;

// 用 HashRouter 而不是 BrowserRouter：Electron loadFile() 加载本地 index.html
// 时 URL 是 file://... 没有真正的 server 解析路径段，BrowserRouter 在刷新或
// 跳转时会 404。HashRouter 把路由放进 # 后面，纯客户端解析，跟 file:// 兼容。
//
// 路由分层：
//   AppShell                 全局顶层 chrome（浏览器预览提示等）
//     ├─ AgentLayout         带 sidebar 的主界面（终端是它的内嵌面板，不是路由）
//     │    ├─ /              默认进 AgentPage（无 chatId）
//     │    ├─ /agent
//     │    ├─ /agent/:chatId
//     │    └─ /settings      设置页（智能体 / Skill / MCP / 综合，按 ?section= 分页面）
//     └─ <包路由>            场景包注册的独立页（如包的调试日志窗）
/**
 * web 应用 bootstrap（2.3 起由产品入口调用）。
 *
 * shell 本体不装载任何包的渲染层贡献：产品入口
 * （products/<id>/web/main.tsx）先静态调用包的 register*Renderer()，
 * 再调本函数——路由注册发生在路由表创建之前。
 */
function renderApplication(root: Root): void {
  const router = createHashRouter([
    {
      path: '/',
      element: <AppShell />,
      children: [
        {
          element: <AgentLayout />,
          children: [
            // The framework's own shell has no credential yet, so its first
            // screen configures one. A product brand keeps its own first run.
            { index: true, element: BRAND_FIRST_RUN ? <SetupPage /> : <AgentPage /> },
            { path: 'agent', element: <AgentPage /> },
            { path: 'agent/:chatId', element: <AgentPage /> },
            { path: 'settings', element: <SettingsPage /> },
          ],
        },
        ...getPackRoutes().map(({ path, Component }) => ({
          path,
          element: <Component />,
        })),
        // Dev-only visual harness. Route is omitted entirely in prod builds so
        // the chunk doesn't ship to end users; `ChatPanelPreviewPage` is
        // intentionally not exported from any production code path either.
        ...(ChatPanelPreviewPage
          ? [
              {
                path: 'preview/chat',
                element: (
                  <Suspense fallback={(<div>loading preview…</div>) as ReactNode}>
                    <ChatPanelPreviewPage />
                  </Suspense>
                ),
              },
            ]
          : []),
      ],
    },
  ]);

  root.render(
    <StrictMode>
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>
    </StrictMode>,
  );
}

export async function bootstrap(): Promise<void> {
  installAppearancePreferences();
  if (import.meta.env.DEV) {
    // 动态 import：prod 构建里 Rollup 把 DEV 分支连同 mock（含其 fixtures）
    // 整体树摇掉，浏览器 dev mock 数据不进产物。
    const { installBrowserDevHostMock } = await import('./lib/browser-dev-host-mock');
    installBrowserDevHostMock();
  }

  // 标题与 favicon 在 bootstrap 时设置——此刻产品入口已完成包注册
  // （品牌 logo 由包经 setBrandLogoUrl 注入，见 brand.ts）。
  configureI18n({
    locales: parseLocales(import.meta.env.VITE_LOCALES),
    defaultLocale: import.meta.env.VITE_DEFAULT_LOCALE || 'en',
  });
  await restoreAppearancePreferences();
  document.documentElement.lang = getLocale() === 'zh' ? 'zh-CN' : getLocale();
  notifyHostLocale(getLocale());
  document.title = BRAND_NAME;
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (icon) {
    icon.type = 'image/png';
    icon.href = getBrandMarkUrl();
  }
  installHostPaste();

  const rootEl = document.getElementById('root');
  if (!rootEl) {
    throw new Error('Missing #root element in index.html');
  }
  const root = createRoot(rootEl);
  const gate = getAppShellGate();
  if (gate?.enabled()) {
    let authenticated = false;
    const onAuthenticated = () => {
      if (authenticated) return;
      authenticated = true;
      renderApplication(root);
    };
    const Gate = gate.Component;
    root.render(
      <StrictMode>
        <I18nProvider>
          <Gate onAuthenticated={onAuthenticated} />
        </I18nProvider>
      </StrictMode>,
    );
    return;
  }

  renderApplication(root);
}

function parseLocales(raw: string | undefined): string[] {
  if (!raw) return ['en'];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return ['en'];
    const locales = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    return locales.length > 0 ? locales : ['en'];
  } catch {
    return ['en'];
  }
}
