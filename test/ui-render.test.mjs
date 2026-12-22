import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_ENTRY = path.resolve(__dirname, '..', 'dist', 'plugin', 'index.js');

function flattenVNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) flattenVNodes(item, out);
    return out;
  }
  out.push(node);
  if (Array.isArray(node.children)) {
    flattenVNodes(node.children, out);
  } else if (node.children && typeof node.children === 'object') {
    if (typeof node.children.default === 'function') flattenVNodes(node.children.default(), out);
    else flattenVNodes(node.children, out);
  }
  return out;
}

function textContent(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node.children === 'string' || typeof node.children === 'number') return String(node.children);
  if (Array.isArray(node.children)) return node.children.map(textContent).join('');
  if (node.children && typeof node.children.default === 'function') return textContent(node.children.default());
  return '';
}

test('createPage renders 3-tab UI, strictly 2 OBS sources, live previews, and P0/P1 settings controls', async () => {
  const mod = await import(pathToFileURL(DIST_ENTRY).href);
  const state = mod.initialState();
  state.pending.push({
    id: 'r1',
    song: {id: 's1', hash: 'a'.repeat(32), title: '晴天', artist: '周杰伦', duration: 269, coverUrl: ''},
    viewer: {id: 'u1', name: '测试观众'},
  });

  const ctx = {
    vue: {
      defineComponent: def => def,
      defineAsyncComponent: x => x,
      h: (tag, b, c) => {
        if (c === undefined && (Array.isArray(b) || typeof b === 'string' || typeof b === 'number' || typeof b === 'function')) {
          return {tag, props: {}, children: b};
        }
        return {tag, props: b || {}, children: c};
      },
      ref: v => ({value: v}),
      watch: () => () => {},
      onBeforeUnmount: () => {},
    },
    css: {inject() {}},
    ui: {components: {PageScrollContainer: 'PageScrollContainer'}},
    player: {
      currentTime: {value: 30},
      duration: {value: 240},
      isPlaying: {value: true},
    },
  };
  const actions = {
    startHelper: async () => {},
    connect: async () => {},
    disconnect: async () => {},
    settings: v => { state.settings = mod.settingsOf({...state.settings, ...v}); },
    saveConnection: async () => state.connection,
    next: async () => {},
    start: async () => {},
    remove: async () => {},
    top: async () => {},
    move: async () => {},
    playNow: async () => {},
    clear: async () => {},
    seek: () => {},
    simulate: async () => ({ok: true}),
    toggleReceive: () => {},
    pause: () => {},
  };
  const current = () => ({id: 's0', hash: 'b'.repeat(32), title: '夜の東側', artist: 'サカナクション', duration: 240});

  const comp = mod.createPage(ctx, state, actions, current, {
    readPlayback: () => ({time: 30, duration: 240, playing: true}),
    resolvedLyric: () => ({trackId: 'b'.repeat(32), lines: [{time: 10, text: '测试实时歌词', translated: 'Live test'}], timeOffset: 0}),
  });
  const render = comp.setup();

  // 1. Console view
  const consoleNodes = flattenVNodes(render());
  const navButtons = consoleNodes.filter(n => n.tag === 'button' && String(n.props.class || '').includes('em-nav-btn'));
  assert.deepEqual(navButtons.map(textContent), ['控制台', 'OBS 展示', '规则设置']);
  assert.ok(consoleNodes.some(n => String(n.props.class || '').includes('is-seekable')), 'progress bar should be seekable');
  assert.ok(consoleNodes.some(n => n.tag === 'button' && textContent(n) === '播放'), 'queue row should include playNow button');

  // 2. Switch to OBS view
  navButtons[1].props.onClick();
  let obsNodes = flattenVNodes(render());
  const obsItems = obsNodes.filter(n => String(n.props.class || '').includes('em-index-item'));
  assert.equal(obsItems.length, 2, 'OBS tab must strictly show 2 sources (Song Widget + Pure Lyrics)');
  const obsText = textContent(obsNodes);
  assert.match(obsText, /歌曲组件/);
  assert.match(obsText, /纯歌词/);
  assert.match(obsText, /测试实时歌词/);
  assert.doesNotMatch(obsText, /完整卡片/);

  // Open song widget style subpanel and confirm live preview exists without removed request notice toggle
  const styleBtn = obsNodes.find(n => n.tag === 'button' && textContent(n) === '组件样式');
  assert.ok(styleBtn);
  styleBtn.props.onClick();
  obsNodes = flattenVNodes(render());
  assert.ok(obsNodes.some(n => String(n.props.class || '').includes('em-song-preview')), 'should render mini /song preview');
  assert.doesNotMatch(textContent(obsNodes), /点歌成功横幅/);

  // 3. Switch to Settings view
  navButtons[2].props.onClick();
  const settingsNodes = flattenVNodes(render());
  const settingsText = textContent(settingsNodes);
  assert.match(settingsText, /复制点歌说明/);
  assert.match(settingsText, /切歌权限/);
  assert.match(settingsText, /管理员名单/);
  assert.match(settingsText, /观众黑名单/);
  assert.match(settingsText, /指令别名/);
});
