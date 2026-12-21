import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeWeeklyVideosIntoHomeLookup, updateWeeklyHomeSections } from './sync-utils.mjs';

test('updates weekly sections as regular video sections without changing their IDs', () => {
  const sections = [
    { id: 'legacy-weekly', type: 'new_this_week', title: 'جديد الأسبوع', limit: 2 },
    { id: 'regular', type: 'videos', videoIds: ['existing'] },
  ];

  const result = updateWeeklyHomeSections(sections, ['newest', 'second', 'third']);

  assert.equal(result.sections[0].id, 'legacy-weekly');
  assert.equal(result.sections[0].type, 'videos');
  assert.equal(result.sections[0].dynamicSource, 'new_this_week');
  assert.equal(result.sections[0].sortEnabled, true);
  assert.equal(result.sections[0].sortOrder, 'newest');
  assert.deepEqual(result.sections[0].videoIds, ['newest', 'second']);
  assert.deepEqual(result.sections[1], sections[1]);
  assert.equal(result.updatedSections.length, 1);
});

test('creates a weekly section when none exists', () => {
  const result = updateWeeklyHomeSections([{ id: 'regular', type: 'videos' }], ['recent']);

  assert.equal(result.sections.length, 2);
  assert.deepEqual(result.sections[1], {
    id: 'new_this_week',
    type: 'videos',
    dynamicSource: 'new_this_week',
    title: 'جديد هذا الأسبوع',
    enabled: true,
    sortEnabled: true,
    sortOrder: 'newest',
    videoIds: ['recent'],
  });
});

test('adds weekly videos to the app lookup while retaining existing entries', () => {
  const lookup = mergeWeeklyVideosIntoHomeLookup(
    [{ channelId: 'channel-1', items: [{ id: 'kept', title: 'Standalone' }, { id: 'existing', title: 'Stale' }] }],
    [
      { channelId: 'channel-1', items: [{ id: 'existing', title: 'Updated' }, { id: 'new-1', title: 'New one' }] },
      { channelId: 'channel-2', items: [{ id: 'new-2', title: 'New two' }] },
    ],
    [{ dynamicSource: 'new_this_week', videoIds: ['new-1', 'new-2', 'new-1'] }]
  );

  assert.deepEqual(lookup, [
    { channelId: 'channel-1', items: [{ id: 'kept', title: 'Standalone' }, { id: 'existing', title: 'Updated' }, { id: 'new-1', title: 'New one' }] },
    { channelId: 'channel-2', items: [{ id: 'new-2', title: 'New two' }] },
  ]);
});
