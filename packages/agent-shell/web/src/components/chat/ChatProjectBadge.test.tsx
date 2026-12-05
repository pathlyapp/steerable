/**
 * ChatProjectBadge / ProjectPickerButton：空列表新建、实时搜索过滤、选择本地文件夹一步绑定。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureI18n, registerLocale, resetI18nForTests } from '@/i18n/runtime';
import type { LocalProject } from '@/lib/local-api';

const createProject = vi.fn();
const updateChatProject = vi.fn();
const updateProject = vi.fn();
const selectDirectory = vi.fn();

vi.mock('@/lib/local-api', () => ({
  createProject: (...args: unknown[]) => createProject(...args),
  updateChatProject: (...args: unknown[]) => updateChatProject(...args),
  updateProject: (...args: unknown[]) => updateProject(...args),
}));

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => ({
    local: { selectDirectory: (...args: unknown[]) => selectDirectory(...args) },
  }),
}));

vi.mock('@/brand', () => ({
  BRAND_NAME: '测试助手',
}));

const { ChatProjectBadge, ProjectPickerButton } = await import('./ChatProjectBadge');

afterEach(() => {
  cleanup();
  resetI18nForTests();
});

beforeEach(() => {
  createProject.mockReset();
  updateChatProject.mockReset();
  updateProject.mockReset();
  selectDirectory.mockReset();
  createProject.mockResolvedValue({
    success: true,
    project: {
      id: 'proj-new',
      name: '演示',
      folderPath: '/tmp/demo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } satisfies LocalProject,
  });
  updateChatProject.mockResolvedValue({});
});

const SAMPLE_PROJECTS: LocalProject[] = [
  {
    id: 'proj-dufu',
    name: '杜甫专题',
    folderPath: '/Users/dev/dufu-slides',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'proj-libai',
    name: '李白诗集',
    folderPath: '/Users/dev/libai-poems',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

describe('ChatProjectBadge 空项目与菜单交互', () => {
  it('关联到项目标题旁和底部都有新建入口，创建后绑定当前会话', async () => {
    const onProjectsChanged = vi.fn(async () => {});
    const onChatProjectChanged = vi.fn(async () => {});
    render(
      <ChatProjectBadge
        chatId="chat-1"
        project={null}
        projects={[]}
        onProjectsChanged={onProjectsChanged}
        onChatProjectChanged={onChatProjectChanged}
      />,
    );

    const trigger = screen.getByRole('button', { name: /Choose a project/ });
    expect(trigger.textContent).toBe('');
    fireEvent.click(trigger);
    expect(screen.getByText('Link to a project')).toBeTruthy();
    expect(screen.getByText('No projects yet')).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'New project' })[0]);
    expect(screen.getByTestId('create-project-dialog')).toBeTruthy();

    fireEvent.change(screen.getByTestId('create-project-name'), { target: { value: '演示' } });
    fireEvent.click(screen.getByTestId('create-project-submit'));

    await waitFor(() => expect(createProject).toHaveBeenCalledWith({ name: '演示' }));
    await waitFor(() => expect(updateChatProject).toHaveBeenCalledWith('chat-1', 'proj-new'));
    expect(onProjectsChanged).toHaveBeenCalled();
    expect(onChatProjectChanged).toHaveBeenCalled();
  });

  it('已关联项目时显示项目名，菜单支持 Escape 与外击关闭且不吞相邻按钮点击', () => {
    const onNeighborClick = vi.fn();
    render(
      <div>
        <ChatProjectBadge
          chatId="chat-1"
          project={SAMPLE_PROJECTS[0]}
          projects={[]}
          onProjectsChanged={vi.fn()}
          onChatProjectChanged={vi.fn()}
        />
        <button type="button" onClick={onNeighborClick}>
          电脑操作员
        </button>
      </div>,
    );

    const badge = screen.getByRole('button', { name: '杜甫专题' });
    fireEvent.click(badge);
    expect(screen.getByRole('menu')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(badge);
    expect(screen.getByRole('menu')).toBeTruthy();
    const neighbor = screen.getByRole('button', { name: '电脑操作员' });
    fireEvent.pointerDown(neighbor);
    fireEvent.click(neighbor);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onNeighborClick).toHaveBeenCalledTimes(1);
  });

  it('会话内选择本地文件夹：新目录自动创建同名项目并关联，已有目录直接复用', async () => {
    const onProjectsChanged = vi.fn(async () => {});
    const onChatProjectChanged = vi.fn(async () => {});
    selectDirectory.mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/dev/su-shi'],
    });
    createProject.mockResolvedValueOnce({
      success: true,
      project: {
        id: 'proj-sushi',
        name: 'su-shi',
        folderPath: '/Users/dev/su-shi',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });

    render(
      <ChatProjectBadge
        chatId="chat-1"
        project={null}
        projects={SAMPLE_PROJECTS}
        onProjectsChanged={onProjectsChanged}
        onChatProjectChanged={onChatProjectChanged}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Choose a project/ }));
    fireEvent.click(screen.getByTestId('pick-local-folder'));

    await waitFor(() =>
      expect(createProject).toHaveBeenCalledWith({
        name: 'su-shi',
        folderPath: '/Users/dev/su-shi',
      }),
    );
    await waitFor(() =>
      expect(updateChatProject).toHaveBeenCalledWith('chat-1', 'proj-sushi'),
    );

    // 已有目录直接复用，不重复创建项目
    createProject.mockClear();
    updateChatProject.mockClear();
    selectDirectory.mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/dev/dufu-slides/'],
    });
    fireEvent.click(screen.getByRole('button', { name: /Choose a project/ }));
    fireEvent.click(screen.getByTestId('pick-local-folder'));

    await waitFor(() =>
      expect(updateChatProject).toHaveBeenCalledWith('chat-1', 'proj-dufu'),
    );
    expect(createProject).not.toHaveBeenCalled();
  });
});

describe('ProjectPickerButton 搜索过滤与本地目录选择', () => {
  it('interpolates the brand in the localized workspace path and offers the folder picker first', () => {
    registerLocale('zh', {
      'Choose a project for the new chat. Without one, a workspace for this chat is created under Documents/{brand}/conversations/': '默认工作区在文稿/{brand}/conversations/ 下',
      'Choose local folder': '选择本地文件夹',
    });
    configureI18n({ locales: ['en', 'zh'], defaultLocale: 'zh', systemLocale: 'zh', storage: null });
    render(<ProjectPickerButton projects={[]} value={null} onChange={vi.fn()} onProjectsChanged={vi.fn()} />);
    const badge = screen.getByTestId('project-badge-button');
    expect(badge.title).toBe('默认工作区在文稿/测试助手/conversations/ 下');
    fireEvent.click(badge);
    expect(screen.getAllByRole('menuitem')[0]).toBe(screen.getByRole('menuitem', { name: '选择本地文件夹' }));
    expect(screen.getByText(/or use a separate workspace for this chat/)).toBeTruthy();
  });

  it('空态点新建项目会打开弹窗并在创建后选中', async () => {
    const onChange = vi.fn();
    const onProjectsChanged = vi.fn(async () => {});
    render(
      <ProjectPickerButton
        projects={[]}
        value={null}
        onChange={onChange}
        onProjectsChanged={onProjectsChanged}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Choose a project/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New project' }));
    fireEvent.change(screen.getByTestId('create-project-name'), { target: { value: '演示' } });
    fireEvent.click(screen.getByTestId('create-project-submit'));

    await waitFor(() => expect(createProject).toHaveBeenCalledWith({ name: '演示' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('proj-new'));
    expect(onProjectsChanged).toHaveBeenCalled();
  });

  it('支持实时按项目名或路径搜索，无匹配时显示空提示，一步选择本地文件夹即选中', async () => {
    const onChange = vi.fn();
    const onProjectsChanged = vi.fn(async () => {});
    selectDirectory.mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/dev/wangwei'],
    });
    createProject.mockResolvedValueOnce({
      success: true,
      project: {
        id: 'proj-wangwei',
        name: 'wangwei',
        folderPath: '/Users/dev/wangwei',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });

    render(
      <ProjectPickerButton
        projects={SAMPLE_PROJECTS}
        value={null}
        onChange={onChange}
        onProjectsChanged={onProjectsChanged}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Choose a project/ }));
    const search = screen.getByTestId('project-search-input');
    fireEvent.change(search, { target: { value: 'libai' } });
    expect(screen.getByRole('menuitem', { name: '李白诗集' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '杜甫专题' })).toBeNull();

    fireEvent.change(search, { target: { value: '不存在的目录' } });
    expect(screen.getByText('No matching projects')).toBeTruthy();

    fireEvent.click(screen.getByTestId('pick-local-folder'));
    await waitFor(() =>
      expect(createProject).toHaveBeenCalledWith({
        name: 'wangwei',
        folderPath: '/Users/dev/wangwei',
      }),
    );
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('proj-wangwei'));
  });
});
