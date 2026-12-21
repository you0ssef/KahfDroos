import fs from 'node:fs';
import path from 'node:path';

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

export function itemsFrom(file) {
  const value = readJson(file, {});
  return Array.isArray(value) ? value : (Array.isArray(value.items) ? value.items : []);
}

export function writeItems(file, items) {
  writeJson(file, { items });
}

export function due(value, interval) {
  return !value || Date.now() - new Date(value).getTime() >= interval;
}

export function force(forceUpdate, name) {
  return forceUpdate === 'all' || forceUpdate === name;
}

export function validId(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function updateWeeklyHomeSections(sections, weeklyVideoIds) {
  if (!Array.isArray(sections)) return { sections, updatedSections: [] };

  const updatedSections = [];
  let nextSections = sections.map((section) => {
    const isWeekly = section.dynamicSource === 'new_this_week'
      || section.id === 'new_this_week'
      || section.type === 'new_this_week';
    if (!isWeekly) return section;

    const limit = Number.isFinite(section.limit) && section.limit > 0
      ? Math.floor(section.limit)
      : weeklyVideoIds.length;
    const updated = {
      ...section,
      type: 'videos',
      dynamicSource: 'new_this_week',
      sortEnabled: true,
      sortOrder: 'newest',
      videoIds: weeklyVideoIds.slice(0, limit),
    };
    updatedSections.push(updated);
    return updated;
  });

  if (updatedSections.length === 0) {
    const section = {
      id: 'new_this_week',
      type: 'videos',
      dynamicSource: 'new_this_week',
      title: 'جديد هذا الأسبوع',
      enabled: true,
      sortEnabled: true,
      sortOrder: 'newest',
      videoIds: weeklyVideoIds,
    };
    nextSections = [...nextSections, section];
    updatedSections.push(section);
  }

  return { sections: nextSections, updatedSections };
}

export function mergeWeeklyVideosIntoHomeLookup(homeVideos, videoIndex, sections) {
  const videosById = new Map();
  for (const group of videoIndex) {
    for (const item of group.items) {
      videosById.set(item.id, { item, channelId: group.channelId });
    }
  }

  const groups = Array.isArray(homeVideos)
    ? homeVideos.map((group) => ({ ...group, items: [...(group.items || [])] }))
    : [];
  const groupsByChannel = new Map(groups.map((group) => [group.channelId, group]));
  const includedIds = new Set();
  for (const group of groups) {
    group.items = group.items.map((item) => {
      includedIds.add(item.id);
      const indexed = videosById.get(item.id);
      return indexed ? { ...item, ...indexed.item } : item;
    });
  }

  for (const section of sections) {
    if (section.dynamicSource !== 'new_this_week') continue;
    for (const id of section.videoIds || []) {
      if (includedIds.has(id)) continue;
      const indexed = videosById.get(id);
      if (!indexed) continue;

      let group = groupsByChannel.get(indexed.channelId);
      if (!group) {
        group = { channelId: indexed.channelId, items: [] };
        groups.push(group);
        groupsByChannel.set(indexed.channelId, group);
      }
      const lookupItem = { ...indexed.item };
      group.items.push(lookupItem);
      includedIds.add(id);
    }
  }

  return groups;
}
