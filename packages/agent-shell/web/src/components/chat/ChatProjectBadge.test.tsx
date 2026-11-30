/**
 * ChatProjectBadge / ProjectPickerButton：空列表可直接新建项目。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalProject } from '@/lib/local-api';

const createProject = vi.fn();
const updateChatProject = vi.fn();
const updateProject = vi.fn();

vi.mock('@/lib/local-api', () => ({
  createProject: (...args: unknown[]) => createProject(...args),
  updateChatProject: (...args: unknown[]) => updateChatProject(...args),
  updateProject: (...args: unknown[]) => updateProject(...args),
}));

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => ({
    local: { selectDirectory: vi.fn() },
  }),
}));

vi.mock('@/brand', () => ({
  BRAND_NAME: '测试助手',
}));

const { ChatProjectBadge, ProjectPickerButton } = await import('./ChatProjectBadge');

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  createProject.mockReset();
  updateChatProject.mockReset();
  updateProject.mockReset();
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

describe('ChatProjectBadge 空项目', () => {
  it('关联到项目标题旁和空态都有新建入口，创建后绑定当前会话', async () => {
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
          project={{
            id: 'proj-1',
            name: '杜甫专题',
            folderPath: '/tmp/dufu',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }}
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
});

describe('ProjectPickerButton 空项目', () => {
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
});
