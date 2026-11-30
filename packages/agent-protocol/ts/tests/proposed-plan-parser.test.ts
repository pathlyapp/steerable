import { describe, expect, it } from 'vitest';
import {
  extractLatestProposedPlan,
  extractProposedPlans,
  splitMessageWithProposedPlans,
} from '../src/proposed-plan-parser.js';

describe('proposed-plan-parser', () => {
  it('T-PROTO-01 parses <proposed_plan> blocks with nested code fences without premature termination', () => {
    const message = [
      '我已经核对了数据库迁移脚本，方案如下：',
      '',
      '<proposed_plan>',
      '# 导出任务进度恢复方案',
      '',
      '复用现有 SSE 通道推送进度，并在 SQLite 落库任务状态。',
      '',
      '## 数据库变更',
      '```sql',
      'CREATE TABLE export_jobs (',
      '  id TEXT PRIMARY KEY,',
      '  status TEXT NOT NULL',
      ');',
      '```',
      '',
      '## 实施步骤',
      '- [ ] 扩展 `schema.ts` 新增 `export_jobs` 表',
      '- [ ] 改造 `export-worker.ts` 发射分片进度事件',
      '- [x] 核对现有鉴权中间件兼容性',
      '</proposed_plan>',
      '',
      '补充说明：默认保留最近 20 条记录。',
    ].join('\n');

    const segments = splitMessageWithProposedPlans(message);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toEqual({
      kind: 'markdown',
      content: '我已经核对了数据库迁移脚本，方案如下：\n',
    });
    expect(segments[1]?.kind).toBe('plan');
    if (segments[1]?.kind === 'plan') {
      expect(segments[1].plan.syntax).toBe('tag');
      expect(segments[1].plan.complete).toBe(true);
      expect(segments[1].plan.title).toBe('导出任务进度恢复方案');
      expect(segments[1].plan.hasRichMarkdown).toBe(true);
      expect(segments[1].plan.markdown).toContain('CREATE TABLE export_jobs');
      expect(segments[1].plan.bodyMarkdown).not.toContain('# 导出任务进度恢复方案');
      expect(segments[1].plan.steps).toEqual([
        { text: '扩展 `schema.ts` 新增 `export_jobs` 表', done: false },
        { text: '改造 `export-worker.ts` 发射分片进度事件', done: false },
        { text: '核对现有鉴权中间件兼容性', done: true },
      ]);
    }
    expect(segments[2]).toEqual({
      kind: 'markdown',
      content: '\n补充说明：默认保留最近 20 条记录。',
    });
  });

  it('T-PROTO-02 ignores literal <proposed_plan> tags inside outer markdown code fences', () => {
    const docDiscussion = [
      '你可以参考下面的标签格式输出：',
      '```markdown',
      '<proposed_plan>',
      '# 示例标题',
      '- [ ] 示例步骤',
      '</proposed_plan>',
      '```',
      '请问你希望先改前端还是后端？',
    ].join('\n');

    expect(extractLatestProposedPlan(docDiscussion)).toBeNull();
    const segments = splitMessageWithProposedPlans(docDiscussion);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.kind).toBe('markdown');
  });

  it('T-PROTO-03 supports streaming unclosed <proposed_plan> and legacy ```plan fences', () => {
    const streaming = [
      '<proposed_plan>',
      '# 实时流式方案',
      '- [ ] 第一步：读取配置',
      '- [ ] 第二步：校验参数',
    ].join('\n');

    const streamPlan = extractLatestProposedPlan(streaming);
    expect(streamPlan).not.toBeNull();
    expect(streamPlan?.syntax).toBe('tag');
    expect(streamPlan?.complete).toBe(false);
    expect(streamPlan?.title).toBe('实时流式方案');
    expect(streamPlan?.steps).toHaveLength(2);

    const legacy = [
      '```plan',
      '# 电脑巡检计划',
      '- [ ] 检查 CPU 与内存占用',
      '- [ ] 检查磁盘剩余空间',
      '```',
    ].join('\n');

    const plans = extractProposedPlans(legacy);
    expect(plans).toHaveLength(1);
    expect(plans[0]?.syntax).toBe('fence');
    expect(plans[0]?.complete).toBe(true);
    expect(plans[0]?.title).toBe('电脑巡检计划');
    expect(plans[0]?.hasRichMarkdown).toBe(false);
    expect(plans[0]?.steps).toEqual([
      { text: '检查 CPU 与内存占用', done: false },
      { text: '检查磁盘剩余空间', done: false },
    ]);
  });
});
