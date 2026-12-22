import assert from 'node:assert/strict';
import {test} from 'node:test';
import {displayTitle, songWidgetTitle} from '../src/core.mjs';

test('displayTitle strips audio file extensions cleanly', () => {
  assert.equal(displayTitle({title: '七里香.flac'}), '七里香');
  assert.equal(displayTitle('Test Song.MP3 '), 'Test Song');
});

test('songWidgetTitle strips redundant artist prefix and foreign Chinese translation parens while keeping version tags', () => {
  assert.equal(
    songWidgetTitle({title: 'サカナクション - 夜の東側 (夜的东侧)', artist: 'サカナクション'}),
    '夜の東側'
  );
  assert.equal(
    songWidgetTitle({name: 'セプテンバー (九月)(札幌 version)', title: 'サカナクション - セプテンバー (九月)(札幌 version)', artist: 'サカナクション'}),
    'セプテンバー (札幌 version)'
  );
  // Async ID3 embeddedMetadata lacking version suffix must NOT overwrite catalog title!
  const beforeID3 = {
    name: 'セプテンバー (九月)(札幌 version)',
    title: 'セプテンバー (九月)(札幌 version)',
    artist: 'サカナクション',
  };
  const afterID3 = {
    ...beforeID3,
    embeddedMetadata: {title: 'セプテンバー', artist: 'sakanaction'},
  };
  assert.equal(songWidgetTitle(beforeID3), 'セプテンバー (札幌 version)');
  assert.equal(songWidgetTitle(afterID3), 'セプテンバー (札幌 version)');
});

test('songWidgetTitle strips duplicate self-repeating parens and preserves Chinese & BV titles', () => {
  assert.equal(songWidgetTitle({title: '群青 (群青)', artist: 'YOASOBI'}), '群青');
  assert.equal(songWidgetTitle({title: '晴天 (Live)', artist: '周杰伦'}), '晴天 (Live)');
  assert.equal(songWidgetTitle({title: '十年 (电影《明年今日》主题曲)', artist: '陈奕迅'}), '十年 (电影《明年今日》主题曲)');
  assert.equal(songWidgetTitle({title: '【翻唱】某首中文歌 (原唱版)', artist: '某UP主'}), '【翻唱】某首中文歌 (原唱版)');
  // Raw unorganized filename falls back to embeddedMetadata.title
  assert.equal(
    songWidgetTitle({title: '01_track.flac', artist: '未知歌手', embeddedMetadata: {title: 'Midnight City', artist: 'M83'}}),
    'Midnight City'
  );
});
