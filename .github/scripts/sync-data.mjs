#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { due, force as forceUpdateType, readJson, validId, writeItems, writeJson, itemsFrom, sleep, updateWeeklyHomeSections, mergeWeeklyVideosIntoHomeLookup } from './sync-utils.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(scriptDir, '..', '..', 'd');
const logsDir = path.join(scriptDir, 'logs');
const statePath = path.join(scriptDir, '.sync-state.json');
const apiBase = 'https://www.googleapis.com/youtube/v3';
const batchSize = 50;
const oneHour = 60 * 60 * 1000;
const twoDays = 2 * 24 * oneHour;
const oneWeek = 7 * 24 * oneHour;
const twentySevenDays = 27 * 24 * oneHour;
const videoMetadataBatchLimit = 20;

const paths = {
  channels: path.join(dataDir, 'c.json'),
  videosDir: path.join(dataDir, 'v'),
  reelsDir: path.join(dataDir, 'r'),
  playlistsDir: path.join(dataDir, 'p'),
  videoIndex: path.join(dataDir, 'v', 'index.json'),
  reelIndex: path.join(dataDir, 'r', 'index.json'),
  playlistIndex: path.join(dataDir, 'p', 'index.json'),
  homeSections: path.join(dataDir, 'a', 's.json'),
  homeSectionsDir: path.join(dataDir, 'a', 's'),
  homeVideos: path.join(dataDir, 'a', 'v.json'),
  standalone: path.join(dataDir, 'a', 'u.json'),
};

const apiKeys = (process.env.YOU_API_KEY || process.env.YOUTUBE_API_KEYS || process.env.YOUTUBE_API_KEY || '')
  .split(',').map((value) => value.trim()).filter(Boolean);
if (apiKeys.length === 0) throw new Error('YOU_API_KEY is required');

let apiKeyIndex = 0;
const state = readJson(statePath, {
  lastVideosAt: null,
  lastChannelsAt: null,
  lastPlaylistsAt: null,
  lastFullAt: null,
  videoCursor: 0,
});
const changed = { videos: 0, channels: 0, playlists: 0, full: false };
const errors = [];

function force(name) {
  return forceUpdateType(process.env.FORCE_UPDATE, name);
}

async function request(endpoint, params) {
  let lastError;
  for (let attempt = 0; attempt < apiKeys.length; attempt += 1) {
    const search = new URLSearchParams({ ...params, key: apiKeys[apiKeyIndex] });
    const response = await fetch(`${apiBase}/${endpoint}?${search}`);
    if (response.ok) {
      await sleep(50);
      return response.json();
    }
    const body = await response.text().catch(() => '');
    lastError = new Error(`${endpoint} failed with ${response.status}: ${body.slice(0, 300)}`);
    if (response.status === 403 && apiKeys.length > 1) {
      apiKeyIndex = (apiKeyIndex + 1) % apiKeys.length;
      continue;
    }
    throw lastError;
  }
  throw lastError || new Error('YouTube request failed');
}

async function channelDetails(ids, includeStatistics = false) {
  const result = new Map();
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    const data = await request('channels', {
      part: includeStatistics ? 'snippet,contentDetails,statistics' : 'snippet,contentDetails',
      id: batch.join(','),
      fields: 'items(id,snippet(title,thumbnails(high(url))),contentDetails(relatedPlaylists(uploads)),statistics(videoCount))',
    });
    for (const item of data.items || []) result.set(item.id, item);
  }
  return result;
}

function videoFromPlaylistItem(item, channel) {
  const id = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId;
  if (!validId(id)) return null;
  const title = item.snippet?.title || '';
  if (['Private video', 'Deleted video', 'فيديو خاص', 'فيديو محذوف'].includes(title)) return null;
  return {
    id,
    title,
    description: item.snippet?.description || '',
    date: item.contentDetails?.videoPublishedAt || item.snippet?.publishedAt || '',
    thumbnail: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.medium?.url || '',
    channelId: channel.id,
    channelTitle: channel.title,
  };
}

async function fetchUploadVideos(channel, knownIds = new Set(), full = false) {
  const playlistId = channel.uploadsPlaylistId || `UU${channel.id.slice(2)}`;
  if (!validId(playlistId)) return { ok: true, items: [] };
  const result = [];
  let pageToken = '';
  const seenTokens = new Set();
  let reachedKnown = false;
  do {
    if (seenTokens.has(pageToken)) throw new Error(`Repeated pagination token for ${channel.id}`);
    seenTokens.add(pageToken);
    const data = await request('playlistItems', {
      part: 'snippet,contentDetails', playlistId, maxResults: '50',
      ...(pageToken ? { pageToken } : {}),
    });
    for (const item of data.items || []) {
      const id = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId;
      if (knownIds.has(id)) { reachedKnown = true; break; }
      const video = videoFromPlaylistItem(item, channel);
      if (video) result.push(video);
    }
    pageToken = reachedKnown ? '' : (data.nextPageToken || '');
  } while (pageToken);
  return { ok: true, items: result };
}

async function videoDetails(ids) {
  const result = new Map();
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    const data = await request('videos', {
      part: 'snippet,contentDetails', id: batch.join(','),
      fields: 'items(id,snippet(title,description,publishedAt,channelId,channelTitle,thumbnails(high(url),medium(url))),contentDetails(duration))',
    });
    for (const item of data.items || []) result.set(item.id, item);
  }
  return result;
}

function mergeVideo(video, item) {
  const duration = item.contentDetails?.duration || '';
  return {
    ...video,
    title: item.snippet?.title ?? video.title,
    description: item.snippet?.description ?? video.description,
    date: item.snippet?.publishedAt ?? video.date,
    thumbnail: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.medium?.url || video.thumbnail,
    channelId: item.snippet?.channelId || video.channelId,
    channelTitle: item.snippet?.channelTitle || video.channelTitle,
    ...(duration ? { durationSeconds: parseDuration(duration) } : {}),
  };
}

function parseDuration(value) {
  const match = value.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return undefined;
  return (Number(match[1] || 0) * 3600) + (Number(match[2] || 0) * 60) + Number(match[3] || 0);
}

function updateChannelRecord(channel, item, updateCount = false) {
  const next = {
    ...channel,
    title: item.snippet?.title || channel.title,
    thumbnail: item.snippet?.thumbnails?.high?.url || channel.thumbnail,
    ...(item.contentDetails?.relatedPlaylists?.uploads ? { uploadsPlaylistId: item.contentDetails.relatedPlaylists.uploads } : {}),
  };
  if (updateCount && item.statistics?.videoCount != null) next.videoCount = Number(item.statistics.videoCount);
  return next;
}

async function updateChannels(channels) {
  const result = await channelDetails(channels.map((channel) => channel.id));
  let count = 0;
  const next = channels.map((channel) => {
    const item = result.get(channel.id);
    if (!item) return channel;
    const updated = updateChannelRecord(channel, item, false);
    if (JSON.stringify(updated) !== JSON.stringify(channel)) count += 1;
    return updated;
  });
  if (count) writeJson(paths.channels, next);
  changed.channels = count;
}

async function updateVideos(channels, full = false) {
  const regular = channels.filter((channel) => !channel.external && validId(channel.id));
  const remote = await channelDetails(regular.map((channel) => channel.id), true);
  let updatedChannels = [...channels];
  let count = 0;

  let vidIdx = 0;
  for (const channel of regular) {
    vidIdx += 1;
    console.log(`  [videos ${vidIdx}/${regular.length}] ${channel.title || channel.id}`);
    const remoteChannel = remote.get(channel.id);
    if (!remoteChannel) continue;
    const localFile = path.join(paths.videosDir, `${channel.id}.json`);
    const localReelsFile = path.join(paths.reelsDir, `${channel.id}.json`);
    const local = itemsFrom(localFile);
    const localReels = itemsFrom(localReelsFile);
    const combinedLocal = [...local, ...localReels];
    const knownIds = new Set(combinedLocal.map((item) => item.id).filter(validId));
    const remoteCount = Number(remoteChannel.statistics?.videoCount || 0);
    const needsFull = full || (remoteCount < combinedLocal.length);
    const fetched = await fetchUploadVideos(channel, needsFull ? new Set() : knownIds, needsFull);
    if (!fetched.ok || (fetched.items.length === 0 && combinedLocal.length > 0 && needsFull)) {
      errors.push(`Skipped empty video result for ${channel.id}`);
      continue;
    }
    let videos;
    if (needsFull) videos = fetched.items;
    else {
      const byId = new Map(combinedLocal.map((item) => [item.id, item]));
      for (const item of fetched.items) byId.set(item.id, item);
      videos = [...byId.values()];
    }
    const idsToRefresh = (full ? videos : fetched.items).map((item) => item.id).filter(validId);
    const details = await videoDetails(idsToRefresh);
    videos = videos.map((item) => details.has(item.id) ? mergeVideo(item, details.get(item.id)) : item);
    videos.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    if (videos.length === 0 && combinedLocal.length > 0) continue;

    const shortsEnabled = Boolean(channel.shortsConfig?.enabled);
    const maxShortSeconds = Number(channel.shortsConfig?.maxMinutes || 1) * 60;
    const regularVideos = shortsEnabled
      ? videos.filter((item) => !(typeof item.durationSeconds === 'number' && item.durationSeconds <= maxShortSeconds))
      : videos;
    const shortVideos = shortsEnabled
      ? videos.filter((item) => typeof item.durationSeconds === 'number' && item.durationSeconds <= maxShortSeconds)
      : [];

    if (JSON.stringify(regularVideos) !== JSON.stringify(local)) {
      writeItems(localFile, regularVideos);
      count += 1;
    }
    if (shortVideos.length > 0 && JSON.stringify(shortVideos) !== JSON.stringify(localReels)) {
      writeItems(localReelsFile, shortVideos);
      count += 1;
    }
    const index = updatedChannels.findIndex((item) => item.id === channel.id);
    if (index >= 0) updatedChannels[index] = { ...updatedChannels[index], videoCount: videos.length, latestVideoDate: videos[0]?.date || updatedChannels[index].latestVideoDate };
  }

  if (full) await refreshExternalVideos(channels);
  if (!full) count += await refreshExistingVideoMetadata(channels);
  if (count) writeJson(paths.channels, updatedChannels);
  changed.videos = count;
}

async function refreshExistingVideoMetadata(channels) {
  const references = [];
  const internalChannels = channels.filter((item) => !item.external);
  let plIdx = 0;
  for (const channel of internalChannels) {
    plIdx += 1;
    console.log(`  [playlists ${plIdx}/${internalChannels.length}] ${channel.title || channel.id}`);
    const file = path.join(paths.videosDir, `${channel.id}.json`);
    for (const item of itemsFrom(file)) if (validId(item.id)) references.push({ channelId: channel.id, id: item.id });
  }
  if (references.length === 0) return 0;
  const start = Number(state.videoCursor || 0) % references.length;
  const selected = [];
  for (let i = 0; i < Math.min(videoMetadataBatchLimit * batchSize, references.length); i += 1) {
    selected.push(references[(start + i) % references.length]);
  }
  state.videoCursor = (start + selected.length) % references.length;
  const details = await videoDetails([...new Set(selected.map((item) => item.id))]);
  const byChannel = new Map();
  for (const reference of selected) {
    if (!details.has(reference.id)) continue;
    if (!byChannel.has(reference.channelId)) byChannel.set(reference.channelId, new Set());
    byChannel.get(reference.channelId).add(reference.id);
  }
  let changedFiles = 0;
  for (const [channelId, ids] of byChannel) {
    const file = path.join(paths.videosDir, `${channelId}.json`);
    const local = itemsFrom(file);
    const next = local.map((item) => ids.has(item.id) && details.has(item.id) ? mergeVideo(item, details.get(item.id)) : item);
    if (JSON.stringify(next) !== JSON.stringify(local)) {
      writeItems(file, next);
      changedFiles += 1;
    }
  }
  return changedFiles;
}

async function refreshExternalVideos(channels) {
  const raw = readJson(paths.standalone, []);
  const groups = Array.isArray(raw) ? raw : [];
  const known = [];
  for (const group of groups) for (const item of group.items || []) if (validId(item.id)) known.push(item);
  const details = await videoDetails([...new Set(known.map((item) => item.id))]);
  for (const group of groups) group.items = (group.items || []).map((item) => details.has(item.id) ? mergeVideo(item, details.get(item.id)) : item);
  if (known.length) writeJson(paths.standalone, groups);
}

async function fetchPlaylistItems(playlistId, channel) {
  const result = [];
  let pageToken = '';
  const seenTokens = new Set();
  do {
    if (seenTokens.has(pageToken)) throw new Error(`Repeated playlist pagination token for ${playlistId}`);
    seenTokens.add(pageToken);
    const data = await request('playlistItems', { part: 'snippet,contentDetails', playlistId, maxResults: '50', ...(pageToken ? { pageToken } : {}) });
    for (const item of data.items || []) {
      const video = videoFromPlaylistItem(item, channel);
      if (video) result.push(video);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return result;
}

async function fetchPlaylists(channelId) {
  const result = [];
  let pageToken = '';
  const seenTokens = new Set();
  do {
    if (seenTokens.has(pageToken)) throw new Error(`Repeated channel playlist token for ${channelId}`);
    seenTokens.add(pageToken);
    const data = await request('playlists', { part: 'snippet,contentDetails', channelId, maxResults: '50', ...(pageToken ? { pageToken } : {}) });
    result.push(...(data.items || []));
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return result;
}

async function updatePlaylists(channels, full = false) {
  let count = 0;
  let chIdx = 0;
  for (const channel of channels) {
    chIdx += 1;
    console.log(`  [channels ${chIdx}/${channels.length}] ${channel.title || channel.id}`);
    const file = path.join(paths.playlistsDir, `${channel.id}.json`);
    const local = itemsFrom(file);
    const remoteItems = channel.external ? [] : await fetchPlaylists(channel.id);
    const source = channel.external
      ? local.map((playlist) => ({ id: playlist.id, snippet: { title: playlist.title }, contentDetails: {} }))
      : remoteItems;
    if (!channel.external && remoteItems.length === 0 && local.length > 0) {
      errors.push(`Skipped empty playlist catalog for ${channel.id}`);
      continue;
    }
    const next = [];
    for (const item of source) {
      if (!validId(item.id)) continue;
      const old = local.find((playlist) => playlist.id === item.id) || {};
      const title = item.snippet?.title || old.title || '';
      const remoteCount = Number(item.contentDetails?.itemCount || 0);
      const metadataChanged = title !== old.title || remoteCount !== Number(old.videoCount || 0);
      const videos = channel.external || full || metadataChanged
        ? await fetchPlaylistItems(item.id, channel)
        : (old.videoIds || []).map((id) => ({ id }));
      if (videos.length === 0 && (old.videoIds || []).length > 0) {
        errors.push(`Skipped empty playlist result for ${item.id}`);
        next.push(old);
        continue;
      }
      next.push({
        ...old,
        id: item.id,
        title,
        description: item.snippet?.description || old.description || '',
        channelId: channel.id,
        channelTitle: channel.title,
        videoIds: videos.map((video) => video.id),
        videoCount: videos.length,
        ...(item.snippet?.thumbnails?.high?.url ? { thumbnail: item.snippet.thumbnails.high.url } : (videos[0]?.thumbnail ? { thumbnail: videos[0].thumbnail } : {})),
      });
    }
    if (JSON.stringify(next) !== JSON.stringify(local)) {
      writeItems(file, next);
      count += 1;
    }
  }
  changed.playlists = count;
}

function rebuildIndexes() {
  const videoIndex = [];
  for (const file of fs.readdirSync(paths.videosDir).filter((name) => name.endsWith('.json') && name !== 'index.json')) {
    const channelId = file.slice(0, -5);
    videoIndex.push({ channelId, items: itemsFrom(path.join(paths.videosDir, file)).filter((item) => validId(item.id)).map((item) => ({ id: item.id, title: item.title, date: item.date, ...(item.durationSeconds != null ? { durationSeconds: item.durationSeconds } : {}) })) });
  }
  writeJson(paths.videoIndex, videoIndex);

  const playlistIndex = [];
  for (const file of fs.readdirSync(paths.playlistsDir).filter((name) => name.endsWith('.json') && name !== 'index.json')) {
    const channelId = file.slice(0, -5);
    playlistIndex.push({ channelId, items: itemsFrom(path.join(paths.playlistsDir, file)).filter((item) => validId(item.id)).map((item) => ({ id: item.id, title: item.title, videoCount: item.videoCount, videoIds: item.videoIds || [] })) });
  }
  writeJson(paths.playlistIndex, playlistIndex);

  const weeklyCutoff = new Date();
  weeklyCutoff.setHours(0, 0, 0, 0);
  weeklyCutoff.setDate(weeklyCutoff.getDate() - 6);
  const allIndexedVideos = videoIndex.flatMap((group) => group.items);
  const weeklyVideoIds = allIndexedVideos
    .filter((item) => item.date && new Date(item.date) >= weeklyCutoff)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .map((item) => item.id);
  const homeSections = readJson(paths.homeSections, []);
  const { sections: nextSections, updatedSections } = updateWeeklyHomeSections(homeSections, weeklyVideoIds);
  if (updatedSections.length > 0) {
    writeJson(paths.homeSections, nextSections);
    for (const section of updatedSections) {
      writeJson(path.join(paths.homeSectionsDir, `${section.id}.json`), section);
    }
  }

  const home = readJson(paths.homeVideos, []);
  if (Array.isArray(home)) {
    writeJson(paths.homeVideos, mergeWeeklyVideosIntoHomeLookup(home, videoIndex, nextSections));
  }
}

function reportPath(type, name) {
  const dir = path.join(logsDir, type);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

function writeReport(type, name, body) {
  fs.writeFileSync(reportPath(type, name), `${body.trim()}\n`, 'utf8');
}

function writeVideoReport() {
  const file = reportPath('videos', 'current.md');
  const day = new Date().toISOString().slice(0, 10);
  const header = `# Video update report\n\nDate: ${day}\n\n`;
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const content = previous.startsWith(`# Video update report\n\nDate: ${day}`) ? previous : header;
  fs.writeFileSync(file, `${content}\n## ${new Date().toISOString()}\n\n- Changed channel files: ${changed.videos}\n- Errors: ${errors.length}\n`, 'utf8');
}

async function main() {
  if (!fs.existsSync(paths.channels)) throw new Error('d/c.json was not found');
  const channels = readJson(paths.channels, []);
  if (!Array.isArray(channels)) throw new Error('d/c.json must contain an array');
  const now = new Date().toISOString();
  const full = force('full') || due(state.lastFullAt, twentySevenDays);
  const runVideos = full || force('videos') || due(state.lastVideosAt, oneHour);
  const runChannels = full || force('channels') || due(state.lastChannelsAt, twoDays);
  const runPlaylists = full || force('playlists') || due(state.lastPlaylistsAt, twoDays);

  console.log(`Starting sync: full=${full}, channels=${runChannels}, videos=${runVideos}, playlists=${runPlaylists}`);

  if (runChannels) {
    console.log('-> Updating channels...');
    await updateChannels(channels);
    state.lastChannelsAt = now;
  }
  if (runVideos) {
    console.log('-> Updating videos...');
    await updateVideos(readJson(paths.channels, channels), full);
    state.lastVideosAt = now;
  }
  if (runPlaylists) {
    console.log('-> Updating playlists...');
    await updatePlaylists(readJson(paths.channels, channels), full);
    state.lastPlaylistsAt = now;
  }
  if (full) state.lastFullAt = now;

  console.log('-> Rebuilding indexes...');
  rebuildIndexes();
  writeJson(statePath, state);

  if (runChannels) writeReport('channels', 'latest.md', `# Channel update report\n\nUpdated at: ${now}\n\n- Changed channels: ${changed.channels}\n- Errors: ${errors.length}`);
  if (runPlaylists) writeReport('playlists', 'latest.md', `# Playlist update report\n\nUpdated at: ${now}\n\n- Changed channel playlist files: ${changed.playlists}\n- Errors: ${errors.length}`);
  if (runVideos) writeVideoReport();
  if (full) writeReport('full', 'latest.md', `# Full update report\n\nUpdated at: ${now}\n\n- Video channel files changed: ${changed.videos}\n- Playlist channel files changed: ${changed.playlists}\n- Errors: ${errors.length}`);

  if (errors.length) {
    console.warn(`Completed with ${errors.length} guarded issue(s)`);
    for (const error of errors) console.warn(error);
  }
  console.log(JSON.stringify({ full, runChannels, runVideos, runPlaylists, changed, errors: errors.length }));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
