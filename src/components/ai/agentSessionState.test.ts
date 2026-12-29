import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentThreadDetail } from '../../../shared/types';
import {
  applyStreamEventToState,
  beginLoadThread,
  buildThreadSnapshot,
  completeLoadThread,
  createInitialSessionState,
  hasRunningJobInThread,
  markRunStartFailed,
  registerStartedRun,
  releaseFinishedRunMapping,
  removeThreadFromState,
  type AgentRunCard,
} from './agentSessionState.ts';

function makeRun(id: string, prompt: string): AgentRunCard {
  return {
    id,
    provider: 'agy',
    providerLabel: 'Antigravity',
    modelLabel: 'Gemini 3 Pro · 高',
    mode: 'edit',
    prompt,
    targetId: 'page-a',
    targetType: 'page',
    targetTitle: '页面A',
    status: 'running',
    text: '',
    tools: [],
    errors: [],
    stderrLines: [],
    changes: null,
    undone: false,
    inserted: false,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeThreadDetail(id: string, title: string, sessionId: string | null, reply: string): AgentThreadDetail {
  return {
    thread: {
      id,
      title,
      provider: 'codex',
      model: 'gpt-5',
      effort: 'medium',
      session_id: sessionId,
      target_id: 'page-b',
      target_type: 'page',
      target_title: '页面B',
      created_at: 500,
      updated_at: 600,
      run_count: 1,
      last_preview: reply,
    },
    runs: [
      {
        id: `run-${id}`,
        provider: 'codex',
        provider_label: 'Codex',
        model_label: 'GPT-5',
        mode: 'readonly',
        prompt: `问题-${id}`,
        target_id: 'page-b',
        target_type: 'page',
        target_title: '页面B',
        selected_text: null,
        status: 'done',
        text: reply,
        tools: [],
        errors: [],
        stderr_lines: [],
        changes: null,
        undone: false,
        inserted: false,
        exit_code: 0,
        created_at: 500,
        updated_at: 600,
      },
    ],
  };
}

test('streaming thread A continues cleanly in background after switching to thread B and persists without polluting B', () => {
  let state = createInitialSessionState();
  const started = registerStartedRun(state, {
    threadId: 'thr-A',
    title: '润色页面A',
    provider: 'agy',
    model: 'gemini-3-pro',
    effort: 'high',
    targetId: 'page-a',
    targetType: 'page',
    targetTitle: '页面A',
    run: makeRun('run-A1', '请帮我润色页面A'),
    now: 1000,
  });
  state = started.state;

  // 切换到历史会话 B
  const loadB = beginLoadThread(state, 'thr-B');
  state = completeLoadThread(loadB.state, loadB.requestSeq, makeThreadDetail('thr-B', '历史B', 'sess-B', '历史回复B'));
  assert.equal(state.activeThreadId, 'thr-B');

  // A 仍在后台接收 session / tool / text / finished 事件
  state = applyStreamEventToState(state, { run_id: 'run-A1', kind: 'session', session_id: 'sess-A-live' }, 1100).state;
  state = applyStreamEventToState(state, { run_id: 'run-A1', kind: 'tool', tool: 'kerno page append' }, 1200).state;
  state = applyStreamEventToState(state, { run_id: 'run-A1', kind: 'text', text: '第一段' }, 1300).state;
  state = applyStreamEventToState(state, { run_id: 'run-A1', kind: 'text', text: '与第二段' }, 1400).state;

  // 未知 run_id 的事件绝对不得写入当前展示会话 B
  const unknownRes = applyStreamEventToState(
    state,
    { run_id: 'run-unknown', kind: 'text', text: '污染内容' },
    1450,
  );
  assert.equal(unknownRes.changed, false);

  // 运行中时即使正在看 B，会话 A 仍受删除保护
  assert.equal(hasRunningJobInThread(state, 'thr-A'), true);
  assert.equal(removeThreadFromState(state, 'thr-A'), null);

  // 停留在 B 等待 A 完成
  const fin = applyStreamEventToState(
    state,
    {
      run_id: 'run-A1',
      kind: 'finished',
      session_id: 'sess-A-live',
      exit_code: 0,
      cancelled: false,
      has_error: false,
      changes: {
        tx_ids: ['tx-a1'],
        op_count: 2,
        affected_items: [{ id: 'page-a', title: '页面A', icon: 'icon:file-text', item_type: 'page' }],
      },
    },
    1500,
  );
  state = fin.state;
  assert.ok(fin.finishedThread);
  assert.equal(fin.finishedThread.id, 'thr-A');
  assert.equal(fin.finishedThread.sessionId, 'sess-A-live');
  assert.equal(fin.finishedThread.runs[0].text, '第一段与第二段');
  assert.equal(fin.finishedThread.runs[0].tools.length, 1);
  assert.equal(fin.finishedThread.runs[0].status, 'done');

  // 确认 B 完全未受影响
  const threadB = state.threadsById['thr-B'];
  assert.equal(threadB.sessionId, 'sess-B');
  assert.equal(threadB.runs.length, 1);
  assert.equal(threadB.runs[0].text, '历史回复B');

  // 模拟持久化并释放映射，再模拟重启从磁盘重载 A
  const snapA = buildThreadSnapshot(fin.finishedThread, 1500);
  state = releaseFinishedRunMapping(state, 'run-A1');
  assert.equal(hasRunningJobInThread(state, 'thr-A'), false);

  let restarted = createInitialSessionState();
  const reloadA = beginLoadThread(restarted, 'thr-A');
  restarted = completeLoadThread(reloadA.state, reloadA.requestSeq, {
    thread: snapA.summary,
    runs: snapA.records,
  });
  const loadedA = restarted.threadsById['thr-A'];
  assert.equal(loadedA.runs.length, 1);
  assert.equal(loadedA.runs[0].text, '第一段与第二段');
  assert.equal(loadedA.runs[0].changes?.tx_ids[0], 'tx-a1');
  assert.equal(loadedA.sessionId, 'sess-A-live');
});

test('out-of-order thread load responses ignore stale results and never regress live in-memory progress', () => {
  let state = createInitialSessionState();
  state = registerStartedRun(state, {
    threadId: 'thr-A',
    title: '会话A',
    provider: 'agy',
    model: '',
    effort: '',
    targetId: 'page-a',
    targetType: 'page',
    targetTitle: '页面A',
    run: makeRun('run-A2', '正在运行'),
    now: 2000,
  }).state;
  state = applyStreamEventToState(state, { run_id: 'run-A2', kind: 'text', text: '最新实时流内容' }, 2100).state;

  // 快速切 B -> C，模拟 B 响应晚于 C 返回
  const reqB = beginLoadThread(state, 'thr-B');
  const reqC = beginLoadThread(reqB.state, 'thr-C');
  state = completeLoadThread(reqC.state, reqC.requestSeq, makeThreadDetail('thr-C', '会话C', 'sess-C', '回复C'));
  assert.equal(state.activeThreadId, 'thr-C');

  // 过期的 reqB 返回必须被忽略
  state = completeLoadThread(state, reqB.requestSeq, makeThreadDetail('thr-B', '会话B', 'sess-B', '回复B'));
  assert.equal(state.activeThreadId, 'thr-C');
  assert.equal(state.threadsById['thr-B'], undefined);

  // 切回运行中的 A：即使磁盘快照较旧，也不能覆盖内存中正在更新的实时流
  const reqA = beginLoadThread(state, 'thr-A');
  state = completeLoadThread(
    reqA.state,
    reqA.requestSeq,
    makeThreadDetail('thr-A', '会话A', null, '旧磁盘快照'),
  );
  assert.equal(state.activeThreadId, 'thr-A');
  assert.equal(state.threadsById['thr-A'].runs[0].text, '最新实时流内容');
  assert.equal(state.threadsById['thr-A'].runs[0].status, 'running');
});

test('background run failure or cancellation only updates owning thread and preserves other threads', () => {
  let state = createInitialSessionState();
  state = registerStartedRun(state, {
    threadId: 'thr-A',
    title: '会话A',
    provider: 'dsh',
    model: '',
    effort: '',
    targetId: 'page-a',
    targetType: 'page',
    targetTitle: '页面A',
    run: makeRun('run-fail', '后台失败任务'),
    now: 3000,
  }).state;

  const reqB = beginLoadThread(state, 'thr-B');
  state = completeLoadThread(reqB.state, reqB.requestSeq, makeThreadDetail('thr-B', '会话B', 'sess-B', '正常B'));

  const failed = markRunStartFailed(state, 'run-fail', '未配置 API Key', 3100);
  state = failed.state;
  assert.equal(failed.failedThread?.id, 'thr-A');
  assert.equal(state.threadsById['thr-A'].runs[0].status, 'error');
  assert.deepEqual(state.threadsById['thr-A'].runs[0].errors, ['未配置 API Key']);
  assert.equal(state.threadsById['thr-B'].runs[0].status, 'done');
  assert.equal(state.activeThreadId, 'thr-B');
});

test('delayed stale load snapshot cannot overwrite a run that finished and released mapping mid-load', () => {
  let state = createInitialSessionState();
  state = registerStartedRun(state, {
    threadId: 'thr-A',
    title: '会话A',
    provider: 'agy',
    model: 'gemini-3-pro',
    effort: 'high',
    targetId: 'page-a',
    targetType: 'page',
    targetTitle: '页面A',
    run: makeRun('run-A-race', '写一段总结'),
    now: 4000,
  }).state;

  // 1. 发起加载历史会话 A（在途期间磁盘读到的还是刚起步时的旧快照：status=running, text='', session_id=null）
  const loadA = beginLoadThread(state, 'thr-A');
  state = loadA.state;

  // 2. 在加载返回前，会话 A 的 AI 运行完成并落库释放 runToThread 映射
  state = applyStreamEventToState(
    state,
    { run_id: 'run-A-race', kind: 'session', session_id: 'a-live' },
    4100,
  ).state;
  state = applyStreamEventToState(
    state,
    { run_id: 'run-A-race', kind: 'text', text: 'finished text' },
    4200,
  ).state;
  state = applyStreamEventToState(
    state,
    {
      run_id: 'run-A-race',
      kind: 'finished',
      session_id: 'a-live',
      exit_code: 0,
      cancelled: false,
      has_error: false,
    },
    4300,
  ).state;
  state = releaseFinishedRunMapping(state, 'run-A-race');
  assert.equal(hasRunningJobInThread(state, 'thr-A'), false);

  // 3. 之前的旧磁盘快照延迟返回（fromRunRecord 会把旧 running 状态转成 cancelled）
  const staleDetail: AgentThreadDetail = {
    thread: {
      id: 'thr-A',
      title: '会话A',
      provider: 'agy',
      model: 'gemini-3-pro',
      effort: 'high',
      session_id: null,
      target_id: 'page-a',
      target_type: 'page',
      target_title: '页面A',
      created_at: 4000,
      updated_at: 4000,
      run_count: 1,
      last_preview: '',
    },
    runs: [
      {
        id: 'run-A-race',
        provider: 'agy',
        provider_label: 'Antigravity',
        model_label: 'Gemini 3 Pro · 高',
        mode: 'edit',
        prompt: '写一段总结',
        target_id: 'page-a',
        target_type: 'page',
        target_title: '页面A',
        selected_text: null,
        status: 'running',
        text: '',
        tools: [],
        errors: [],
        stderr_lines: [],
        changes: null,
        undone: false,
        inserted: false,
        exit_code: null,
        created_at: 4000,
        updated_at: 4000,
      },
    ],
  };

  state = completeLoadThread(state, loadA.requestSeq, staleDetail);
  const thrA = state.threadsById['thr-A'];
  assert.equal(thrA.runs[0].status, 'done');
  assert.equal(thrA.runs[0].text, 'finished text');
  assert.equal(thrA.sessionId, 'a-live');

  // 4. 在途加载期间若删除该会话，旧快照返回也不得将其复活
  const loadB = beginLoadThread(state, 'thr-B');
  state = loadB.state;
  const afterDel = removeThreadFromState(state, 'thr-B');
  assert.ok(afterDel);
  state = completeLoadThread(
    afterDel,
    loadB.requestSeq,
    makeThreadDetail('thr-B', '已删B', 'sess-B', '不应复活'),
  );
  assert.equal(state.threadsById['thr-B'], undefined);
});

test('retrying snapshot save mid-run does not release runToThread mapping until run finishes', () => {
  let state = createInitialSessionState();
  state = registerStartedRun(state, {
    threadId: 'thr-retry',
    title: '重试测试',
    provider: 'agy',
    model: 'gemini-3-pro',
    effort: 'medium',
    targetId: 'page-1',
    targetType: 'page',
    targetTitle: '文档1',
    run: makeRun('run-retry', '流式生成'),
    now: 5000,
  }).state;

  // 1. 收到第一段流式输出
  state = applyStreamEventToState(
    state,
    { run_id: 'run-retry', kind: 'text', text: '第一段' },
    5100,
  ).state;

  // 2. 运行中重试保存成功，即便误传 runId，releaseFinishedRunMapping 也绝不能提前释放 running 映射
  state = releaseFinishedRunMapping(state, 'run-retry');
  assert.equal(state.runToThread['run-retry'], 'thr-retry');

  // 3. 后续流式文本与 finished 事件仍完整落入该运行
  state = applyStreamEventToState(
    state,
    { run_id: 'run-retry', kind: 'text', text: ' + 第二段' },
    5200,
  ).state;
  const fin = applyStreamEventToState(
    state,
    {
      run_id: 'run-retry',
      kind: 'finished',
      session_id: 'sess-retry',
      exit_code: 0,
      cancelled: false,
      has_error: false,
    },
    5300,
  );
  state = fin.state;
  assert.equal(fin.finishedThread?.runs[0].status, 'done');
  assert.equal(fin.finishedThread?.runs[0].text, '第一段 + 第二段');

  // 4. 运行结束后再调用释放才真正清理映射
  state = releaseFinishedRunMapping(state, 'run-retry');
  assert.equal(state.runToThread['run-retry'], undefined);
});
