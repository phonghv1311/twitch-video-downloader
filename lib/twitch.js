/**
 * lib/twitch.js
 * Tương tác với Twitch GQL API & Usher HLS CDN để trích xuất metadata,
 * chất lượng video, tìm kiếm & lọc nâng cao theo Category, Quốc gia (ưu tiên Views),
 * thời lượng (< hoặc > 30p, 1h, 2h, 4h) và phân tích phân đoạn M3U8.
 */

const { URL } = require('url');
const { setTimeout: wait } = require('timers/promises');
const { fetchJSON, fetchText } = require('./network');

const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const GQL_ENDPOINT = 'https://gql.twitch.tv/gql';

const POPULAR_CATEGORIES = [
  'Just Chatting',
  'Minecraft',
  'VALORANT',
  'Grand Theft Auto V',
  'League of Legends',
  'Dota 2',
  'Counter-Strike',
  'Fortnite',
  'Apex Legends',
  'Overwatch 2',
  'Elden Ring',
  'World of Warcraft'
];

const GAME_CATEGORIES = [
  ...POPULAR_CATEGORIES.filter(category => category !== 'Just Chatting'),
  'Counter-Strike 2', 'Dead by Daylight', 'Escape from Tarkov', 'Roblox',
  'PUBG: BATTLEGROUNDS', 'Teamfight Tactics', 'Hearthstone', 'Rocket League',
  'Street Fighter 6', 'Tekken 8', 'Rainbow Six Siege', "Tom Clancy's Rainbow Six Siege",
  'Call of Duty: Warzone', 'Marvel Rivals', 'Path of Exile', 'Path of Exile 2',
  'Diablo IV', 'Old School RuneScape', 'RuneScape', 'Terraria', 'Stardew Valley',
  'Baldur\'s Gate 3', 'Resident Evil 4', 'Hades II', 'Among Us', 'Genshin Impact'
];
const GAME_CATEGORY_NAMES = new Set(GAME_CATEGORIES.map(name => name.toLowerCase()));

const COUNTRY_OPTIONS = [
  { code: 'all', name: 'Toàn cầu (Tất cả)', flag: '🌐', channels: ['caseoh_', 'tfue', 'tarik', 'kaicenat', 'xqc'] },
  { code: 'vi', name: 'Việt Nam (VN)', flag: '🇻🇳', langs: ['vi', 'vie', 'vietnamese'], channels: ['bomman', 'dramatickk', 'optimus', 'mimosa_k', 'thaygiaoba'] },
  { code: 'en', name: 'Mỹ / Quốc tế (US/EN)', flag: '🇺🇸', langs: ['en', 'eng', 'english'], channels: ['caseoh_', 'tfue', 'tarik', 'kaicenat', 'xqc', 'shroud', 'jynxzi'] },
  { code: 'ja', name: 'Nhật Bản (JP)', flag: '🇯🇵', langs: ['ja', 'jpn', 'japanese'], channels: ['kato_junichi0817', 'fps_shaka', 'stylishnoob4', 'sasatikk', 'darumaisgod'] },
  { code: 'ko', name: 'Hàn Quốc (KR)', flag: '🇰🇷', langs: ['ko', 'kor', 'korean'], channels: ['handongsuk', 'woowakgood', 't1_faker'] },
  { code: 'es', name: 'Tây Ban Nha / Mỹ Latinh (ES)', flag: '🇪🇸', langs: ['es', 'spa', 'spanish'], channels: ['ibai', 'auronplay', 'rubius', 'elxokas'] },
  { code: 'fr', name: 'Pháp (FR)', flag: '🇫🇷', langs: ['fr', 'fra', 'french'], channels: ['kamet0', 'squeezie', 'gotaga', 'aminematue'] },
  { code: 'de', name: 'Đức (DE)', flag: '🇩🇪', langs: ['de', 'deu', 'german'], channels: ['eliasn97', 'montanablack88', 'papaplatte', 'trymacs'] },
  { code: 'pt', name: 'Bồ Đào Nha / Brazil (PT/BR)', flag: '🇧🇷', langs: ['pt', 'por', 'portuguese'], channels: ['gaules', 'alanzoka', 'loud_coringa'] },
  { code: 'ru', name: 'Nga (RU)', flag: '🇷🇺', langs: ['ru', 'rus', 'russian'], channels: ['buster', 'bratishkinoff', 'deepins02'] },
  { code: 'th', name: 'Thái Lan (TH)', flag: '🇹🇭', langs: ['th', 'tha', 'thai'], channels: ['fpsthailand', 'viperdemon', 'mithstreamer'] }
];

function parseTwitchUrl(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new Error('Vui lòng nhập đường link Twitch hợp lệ.');
  }

  const input = rawInput.trim();

  const clipsDomainMatch = input.match(/clips\.twitch\.tv\/([A-Za-z0-9_-]+)/i);
  if (clipsDomainMatch) {
    return { type: 'clip', slug: clipsDomainMatch[1] };
  }

  const twitchClipMatch = input.match(/twitch\.tv\/(?:[A-Za-z0-9_]+\/)?clip\/([A-Za-z0-9_-]+)/i);
  if (twitchClipMatch) {
    return { type: 'clip', slug: twitchClipMatch[1] };
  }

  const vodMatch = input.match(/twitch\.tv\/videos\/(\d+)/i);
  if (vodMatch) {
    return { type: 'vod', id: vodMatch[1] };
  }

  if (/^\d+$/.test(input)) {
    return { type: 'vod', id: input };
  }

  const channelMatch = input.match(/twitch\.tv\/([A-Za-z0-9_]+)\/?$/i);
  if (channelMatch && !['videos', 'directory', 'downloads', 'settings', 'p'].includes(channelMatch[1].toLowerCase())) {
    return { type: 'channel', login: channelMatch[1].toLowerCase() };
  }

  if (/^[A-Za-z0-9_-]+$/.test(input)) {
    return { type: 'clip', slug: input };
  }

  throw new Error(`Đường dẫn Twitch không hợp lệ: "${input}". Vui lòng nhập link VOD (videos/...), Clip (clip/...) hoặc Kênh Live.`);
}

async function gqlRequest(query, variables = {}, { allowPartial = false } = {}) {
  const payload = { query, variables };
  const options = {
    method: 'POST',
    headers: {
      'Client-ID': TWITCH_CLIENT_ID,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  };
  for (let attempt = 0; ; attempt++) {
    const res = await fetchJSON(GQL_ENDPOINT, options);
    if (!res.errors?.length) return res.data;
    const messages = res.errors.map(error => error.message);
    const transient = messages.every(message => /service error|internal server error|temporarily unavailable|timeout/i.test(message));
    if (transient && attempt < 2) {
      await wait(300 * 2 ** attempt);
      continue;
    }
    if (transient && allowPartial && Object.values(res.data || {}).some(value => value != null)) return res.data;
    const error = new Error(transient
      ? 'Twitch tạm thời không phản hồi sau nhiều lần thử. Vui lòng thử lại sau.'
      : `Lỗi Twitch GQL: ${messages.join(', ')}`);
    if (transient) error.code = 'TWITCH_SERVICE_UNAVAILABLE';
    throw error;
  }
}

async function getVodAccessToken(vodId) {
  const query = `
    query GetVodAccessToken($vodID: ID!) {
      videoPlaybackAccessToken(
        id: $vodID,
        params: {
          platform: "web",
          playerBackend: "mediaplayer",
          playerType: "site"
        }
      ) {
        value
        signature
      }
    }
  `;

  const data = await gqlRequest(query, { vodID: vodId });
  const token = data?.videoPlaybackAccessToken;
  if (!token) {
    throw new Error(`Không thể lấy mã bảo mật (Playback Access Token) cho VOD ${vodId}. Video có thể đã bị xóa hoặc yêu cầu đăng nhập Subscriber.`);
  }
  return token;
}

async function getVodInfo(vodId) {
  const query = `
    query GetVideoMetadata($id: ID!) {
      video(id: $id) {
        id
        title
        description
        lengthSeconds
        createdAt
        publishedAt
        viewCount
        previewThumbnailURL(height: 360, width: 640)
        owner {
          id
          login
          displayName
        }
        game {
          id
          name
          boxArtURL
        }
      }
    }
  `;

  const data = await gqlRequest(query, { id: vodId });
  const video = data?.video;
  if (!video) {
    throw new Error(`Không tìm thấy Twitch Video VOD với mã: "${vodId}". Video có thể đã bị xóa.`);
  }

  const token = await getVodAccessToken(vodId);
  const usherUrl = `https://usher.ttvnw.net/vod/${vodId}.m3u8?nauth=${encodeURIComponent(token.value)}&nauthsig=${token.signature}&allow_source=true&allow_audio_only=true`;

  const m3u8MasterContent = await fetchText(usherUrl);
  const rawQualities = parseMasterM3u8(m3u8MasterContent);

  const sourceQuality = rawQualities.find(q => q.isSource) || rawQualities[0] || {};
  const sourceUrl = sourceQuality.url || '';

  const qualities = [
    {
      id: '1080p',
      label: '1080p Full HD (1920x1080, 16:9) - Chuẩn CapCut [Mặc định]',
      resolution: '1920x1080',
      targetResolution: '1080p',
      fps: sourceQuality.fps || 60,
      url: sourceUrl,
      isSource: true
    },
    {
      id: '2k',
      label: '2K QHD (2560x1440, 16:9) - Siêu sắc nét cho CapCut',
      resolution: '2560x1440',
      targetResolution: '2k',
      fps: sourceQuality.fps || 60,
      url: sourceUrl,
      isSource: false
    }
  ];

  return {
    type: 'vod',
    id: video.id,
    title: video.title || 'Twitch Video VOD',
    description: video.description || '',
    broadcaster: video.owner?.displayName || video.owner?.login || 'Ẩn danh',
    broadcasterLogin: video.owner?.login || '',
    game: video.game?.name || 'Chưa phân loại',
    durationSeconds: video.lengthSeconds || 0,
    formattedDuration: formatDuration(video.lengthSeconds || 0),
    viewCount: video.viewCount || 0,
    createdAt: video.createdAt,
    thumbnailUrl: video.previewThumbnailURL,
    qualities
  };
}

async function getChannelLatestVod(channelLogin) {
  const query = `
    query GetChannelLatestVod($login: String!) {
      user(login: $login) {
        id
        login
        displayName
        videos(first: 1, sort: TIME) {
          edges {
            node {
              id
              title
            }
          }
        }
      }
    }
  `;
  const data = await gqlRequest(query, { login: channelLogin });
  const user = data?.user;
  if (!user) {
    throw new Error(`Không tìm thấy kênh Twitch: "${channelLogin}".`);
  }
  const firstVideo = user.videos?.edges?.[0]?.node;
  if (!firstVideo) {
    throw new Error(`Kênh "${user.displayName}" hiện không có video đã live (Past Broadcast/VOD) nào.`);
  }
  return getVodInfo(firstVideo.id);
}

async function getClipInfo(slug) {
  const query = `
    query GetClipMetadata($slug: ID!) {
      clip(slug: $slug) {
        id
        slug
        title
        viewCount
        createdAt
        durationSeconds
        thumbnailURL
        broadcaster {
          displayName
          login
        }
        curator {
          displayName
          login
        }
        game {
          name
        }
        playbackAccessToken(params: {platform: "web", playerType: "site"}) {
          signature
          value
        }
        videoQualities {
          frameRate
          quality
          sourceURL
        }
      }
    }
  `;

  const data = await gqlRequest(query, { slug });
  const clip = data?.clip;
  if (!clip) {
    throw new Error(`Không tìm thấy Twitch Clip với mã: "${slug}". Clip có thể đã bị xóa hoặc đặt ở chế độ riêng tư.`);
  }

  const token = clip.playbackAccessToken;
  const tokenQuery = (token && token.signature && token.value)
    ? `?sig=${token.signature}&token=${encodeURIComponent(token.value)}`
    : '';

  const raw1080 = (clip.videoQualities || []).find(q => q.quality === '1080') || (clip.videoQualities || [])[0];
  const sourceDirectUrl = raw1080 ? `${raw1080.sourceURL}${tokenQuery}` : '';

  const qualities = [
    {
      id: '1080p',
      label: '1080p Full HD (1920x1080, 16:9) - Chuẩn CapCut [Mặc định]',
      resolution: '1920x1080',
      targetResolution: '1080p',
      fps: raw1080?.frameRate || 60,
      url: sourceDirectUrl,
      isSource: true
    },
    {
      id: '2k',
      label: '2K QHD (2560x1440, 16:9) - Siêu sắc nét cho CapCut',
      resolution: '2560x1440',
      targetResolution: '2k',
      fps: raw1080?.frameRate || 60,
      url: sourceDirectUrl,
      isSource: false
    }
  ];

  return {
    type: 'clip',
    id: clip.id,
    slug: clip.slug,
    title: clip.title || 'Twitch Clip',
    broadcaster: clip.broadcaster?.displayName || clip.broadcaster?.login || 'Ẩn danh',
    broadcasterLogin: clip.broadcaster?.login || '',
    curator: clip.curator?.displayName || '',
    game: clip.game?.name || 'Chưa phân loại',
    durationSeconds: clip.durationSeconds || 0,
    formattedDuration: formatDuration(clip.durationSeconds || 0),
    viewCount: clip.viewCount || 0,
    createdAt: clip.createdAt,
    thumbnailUrl: clip.thumbnailURL,
    qualities
  };
}

function parseMasterM3u8(m3u8Content) {
  const lines = m3u8Content.split(/\r?\n/);
  const qualities = [];
  let currentInfo = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA:TYPE=VIDEO') || line.startsWith('#EXT-X-STREAM-INF:')) {
      if (!currentInfo) currentInfo = {};

      const nameMatch = line.match(/NAME="([^"]+)"/);
      if (nameMatch) currentInfo.name = nameMatch[1];

      const groupIdMatch = line.match(/GROUP-ID="([^"]+)"/);
      if (groupIdMatch) currentInfo.groupId = groupIdMatch[1];

      const resMatch = line.match(/RESOLUTION=(\d+x\d+)/);
      if (resMatch) currentInfo.resolution = resMatch[1];

      const fpsMatch = line.match(/FRAME-RATE=([0-9.]+)/);
      if (fpsMatch) currentInfo.fps = Math.round(parseFloat(fpsMatch[1]));

      const bwMatch = line.match(/BANDWIDTH=(\d+)/);
      if (bwMatch) currentInfo.bandwidth = parseInt(bwMatch[1], 10);
    } else if (line.startsWith('http://') || line.startsWith('https://')) {
      const isSource = currentInfo?.groupId === 'chunked' || currentInfo?.name?.includes('source') || currentInfo?.name === '1080p60';
      qualities.push({
        id: currentInfo?.groupId || currentInfo?.name || `q_${qualities.length}`,
        label: currentInfo?.name || currentInfo?.resolution || 'Stream',
        resolution: currentInfo?.resolution || '1920x1080',
        fps: currentInfo?.fps || 60,
        bandwidth: currentInfo?.bandwidth || 0,
        isSource: Boolean(isSource),
        url: line
      });
      currentInfo = null;
    }
  }

  qualities.sort((a, b) => {
    if (a.isSource && !b.isSource) return -1;
    if (!a.isSource && b.isSource) return 1;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });

  return qualities;
}

async function getLiveStreamAccessToken(channelLogin) {
  const query = `
    query GetLiveStreamAccessToken($login: String!) {
      streamPlaybackAccessToken(
        channelName: $login,
        params: {
          platform: "web",
          playerBackend: "mediaplayer",
          playerType: "site"
        }
      ) {
        value
        signature
      }
    }
  `;
  const data = await gqlRequest(query, { login: channelLogin });
  const token = data?.streamPlaybackAccessToken;
  if (!token) {
    throw new Error(`Không thể lấy access token cho kênh live "${channelLogin}".`);
  }
  return token;
}

async function getLiveChannelInfo(channelLogin) {
  const query = `
    query GetChannelLiveMetadata($login: String!) {
      user(login: $login) {
        id
        login
        displayName
        stream {
          id
          title
          viewersCount
          createdAt
          game { name }
        }
      }
    }
  `;
  const data = await gqlRequest(query, { login: channelLogin });
  const user = data?.user;
  if (!user) {
    throw new Error(`Không tìm thấy kênh Twitch: "${channelLogin}".`);
  }

  const stream = user.stream;
  const token = await getLiveStreamAccessToken(channelLogin);
  const usherUrl = `https://usher.ttvnw.net/api/channel/hls/${channelLogin}.m3u8?client_id=${TWITCH_CLIENT_ID}&token=${encodeURIComponent(token.value)}&sig=${token.signature}&allow_source=true`;

  const m3u8MasterContent = await fetchText(usherUrl);
  const rawQualities = parseMasterM3u8(m3u8MasterContent);
  const sourceQuality = rawQualities.find(q => q.isSource) || rawQualities[0] || {};
  const sourceUrl = sourceQuality.url || '';

  const qualities = [
    {
      id: '1080p',
      label: '1080p Full HD (1920x1080, 16:9) - Chuẩn CapCut [Mặc định]',
      resolution: '1920x1080',
      targetResolution: '1080p',
      fps: sourceQuality.fps || 60,
      url: sourceUrl,
      isSource: true
    },
    {
      id: '2k',
      label: '2K QHD (2560x1440, 16:9) - Siêu sắc nét cho CapCut',
      resolution: '2560x1440',
      targetResolution: '2k',
      fps: sourceQuality.fps || 60,
      url: sourceUrl,
      isSource: false
    }
  ];

  return {
    type: 'live',
    isLive: true,
    id: stream?.id || user.login,
    title: stream?.title || `Live Stream của ${user.displayName}`,
    broadcaster: user.displayName,
    broadcasterLogin: user.login,
    game: stream?.game?.name || 'Twitch Stream',
    durationSeconds: 0,
    formattedDuration: '🔴 LIVE',
    viewCount: stream?.viewersCount || 0,
    createdAt: stream?.createdAt || new Date().toISOString(),
    thumbnailUrl: `https://static-cdn.jtvnw.net/previews-ttv/live_user_${user.login}-320x180.jpg`,
    qualities
  };
}

async function parseSubPlaylistSegments(subM3u8Url, { signal } = {}) {
  const content = await fetchText(subM3u8Url, { signal });
  const lines = content.split(/\r?\n/);
  const baseUrl = subM3u8Url.substring(0, subM3u8Url.lastIndexOf('/') + 1);

  const rawSegments = [];
  let currentDuration = 0;
  let totalVideoDuration = 0;
  let currentInitUrl = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MAP:')) {
      const match = line.match(/URI="([^"]+)"/);
      if (match) {
        currentInitUrl = (match[1].startsWith('http://') || match[1].startsWith('https://'))
          ? match[1]
          : new URL(match[1], baseUrl).toString();
      }
    } else if (line.startsWith('#EXTINF:')) {
      const match = line.match(/#EXTINF:([0-9.]+)/);
      currentDuration = match ? parseFloat(match[1]) : 0;
    } else if (!line.startsWith('#')) {
      const segUrl = (line.startsWith('http://') || line.startsWith('https://'))
        ? line
        : new URL(line, baseUrl).toString();

      const segStart = totalVideoDuration;
      const segEnd = totalVideoDuration + currentDuration;
      totalVideoDuration = segEnd;

      rawSegments.push({
        index: rawSegments.length,
        url: segUrl,
        duration: currentDuration,
        startTime: segStart,
        endTime: segEnd,
        initUrl: currentInitUrl
      });

      currentDuration = 0;
    }
  }

  return {
    totalSegments: rawSegments.length,
    totalDuration: totalVideoDuration,
    selectedSegments: rawSegments,
    selectedDuration: totalVideoDuration,
    initUrl: currentInitUrl,
    isFmp4: Boolean(currentInitUrl)
  };
}

/**
 * YÊU CẦU 1 & 2: Tìm kiếm & Lọc video/clips theo:
 * - Quốc gia (ưu tiên video xem nhiều theo quốc gia)
 * - Category
 * - Thời lượng (< hoặc > 30p, 1h, 2h, 4h, 8h)
 * - Sắp xếp Lượt xem nhiều nhất (Views DESC), Mới nhất (Recent)
 */
async function searchTwitchVideosAndClips({
  query = '',
  searchScope = 'all',
  streamer = '',
  gamesOnly = false,
  category = 'all',
  country = 'all', // Yêu cầu 2: 'all', 'vi', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'pt', 'ru', 'th'
  videoType = 'all', // 'all', 'vod', 'clip'
  minDuration = 0, // Yêu cầu 3: Lọc khoảng thời lượng Between (giây hoặc '00:30:00')
  maxDuration = 0, // Yêu cầu 3: Lọc khoảng thời lượng Between (giây hoặc '04:00:00')
  durationFrom = 0,
  durationTo = 0,
  hoursFilter = 'all', // Tương thích ngược: 'all', 'lt_30m', 'gt_30m', 'lt_1', 'gt_1', 'lt_2', 'gt_2', 'lt_4', 'gt_4', 'gt_8'
  sortBy = 'views', // 'views', 'recent', 'duration_desc', 'duration_asc'
  limit = 30
} = {}, includeResult = () => true) {
  const searchQuery = (query || '').trim();
  const selectedStreamer = typeof streamer === 'string' ? streamer.trim() : '';
  const channelOnly = Boolean(selectedStreamer) || searchScope === 'channel_archives';
  const archivesOnly = channelOnly || searchScope === 'archives';
  const channelMatch = channelOnly
    ? (selectedStreamer || searchQuery).match(/^(?:(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/|@)?([a-z0-9_]+)(?:\/videos)?\/?$/i)
    : null;
  if (channelOnly && !channelMatch) {
    throw new Error('Nhập tên tài khoản hoặc đường dẫn kênh Twitch để lọc các buổi đã live.');
  }
  const targetCategory = (category && category !== 'all')
    ? category.trim() : (searchQuery || (gamesOnly ? 'Minecraft' : 'Just Chatting'));

  // Xác định kênh mục tiêu nếu lọc theo Quốc gia
  const countryObj = COUNTRY_OPTIONS.find(c => c.code === country) || COUNTRY_OPTIONS[0];
  const targetChannel = searchQuery || (countryObj.channels ? countryObj.channels[0] : 'caseoh_');

  const channelVideos = `
        videos(first: 30, sort: $sortOrder) {
          edges {
            node {
              id
              title
              lengthSeconds
              viewCount
              createdAt
              broadcastType
              previewThumbnailURL(height: 180, width: 320)
              game {
                name
              }
            }
          }
        }
  `;

  const combinedSearchGQL = `
    query SearchChannelAndCategory($channel: String!, $game: String!, $sortOrder: VideoSort) {
      user(login: $channel) {
        id
        login
        displayName
        profileImageURL(width: 150)
        ${channelVideos}
        clips(first: 30) {
          edges {
            node {
              slug
              title
              durationSeconds
              viewCount
              createdAt
              thumbnailURL
              broadcaster {
                displayName
                login
              }
              game {
                name
              }
            }
          }
        }
      }
      game(name: $game) {
        id
        name
        boxArtURL
        videos(first: 30, sort: $sortOrder) {
          edges {
            node {
              id
              title
              lengthSeconds
              viewCount
              createdAt
              broadcastType
              previewThumbnailURL(height: 180, width: 320)
              owner {
                displayName
                login
              }
              game {
                name
              }
            }
          }
        }
        clips(first: 30) {
          edges {
            node {
              slug
              title
              durationSeconds
              viewCount
              createdAt
              thumbnailURL
              broadcaster {
                displayName
                login
              }
            }
          }
        }
      }
      streams(first: 30, options: {sort: VIEWER_COUNT}) {
        edges {
          node {
            broadcaster {
              login
              displayName
              broadcastSettings {
                language
                title
                game {
                  name
                }
              }
              videos(first: 5, sort: VIEWS) {
                edges {
                  node {
                    id
                    title
                    lengthSeconds
                    viewCount
                    createdAt
                    broadcastType
                    previewThumbnailURL(height: 180, width: 320)
                    game {
                      name
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  `;

  const sortGql = (sortBy === 'recent') ? 'TIME' : 'VIEWS';

  const channelArchivesGQL = `
    query SearchChannelArchives($channel: String!, $sortOrder: VideoSort) {
      user(login: $channel) {
        login
        displayName
        ${channelVideos}
      }
    }
  `;

  const data = channelOnly
    ? await gqlRequest(channelArchivesGQL, { channel: channelMatch[1].toLowerCase(), sortOrder: sortGql }, { allowPartial: true })
    : await gqlRequest(combinedSearchGQL, {
      channel: targetChannel,
      game: targetCategory,
      sortOrder: sortGql
    }, { allowPartial: true });

  const results = [];

  // 1. Trích xuất VODs (Video đã live / Past Broadcasts) từ Streamer chỉ định
  if (data?.user?.videos?.edges) {
    for (const edge of data.user.videos.edges) {
      const v = edge?.node;
      if (!v?.id || (channelOnly && v.broadcastType !== 'ARCHIVE')) continue;
      results.push({
        id: v.id,
        type: 'vod',
        isLive: false,
        isPastBroadcast: true,
        broadcastType: v.broadcastType,
        title: v.title || 'Twitch Video (Đã live)',
        broadcaster: data.user.displayName || data.user.login,
        broadcasterLogin: data.user.login,
        game: v.game?.name || (channelOnly ? 'Không rõ' : targetCategory),
        actualCategory: v.game?.name,
        durationSeconds: v.lengthSeconds || 0,
        formattedDuration: formatDuration(v.lengthSeconds || 0),
        viewCount: v.viewCount || 0,
        createdAt: v.createdAt,
        thumbnailUrl: v.previewThumbnailURL,
        url: `https://www.twitch.tv/videos/${v.id}`,
        country: countryObj.code
      });
    }
  }

  // 2. Trích xuất Clips từ Streamer chỉ định
  if (data?.user?.clips?.edges) {
    for (const edge of data.user.clips.edges) {
      const c = edge?.node;
      if (!c?.slug) continue;
      results.push({
        id: c.slug,
        type: 'clip',
        isLive: false,
        isPastBroadcast: false,
        title: c.title || 'Twitch Clip',
        broadcaster: c.broadcaster?.displayName || data.user.displayName || data.user.login || 'Streamer',
        broadcasterLogin: c.broadcaster?.login || data.user.login,
        game: c.game?.name || targetCategory,
        actualCategory: c.game?.name,
        durationSeconds: c.durationSeconds || 0,
        formattedDuration: formatDuration(c.durationSeconds || 0),
        viewCount: c.viewCount || 0,
        createdAt: c.createdAt,
        thumbnailUrl: c.thumbnailURL,
        url: `https://clips.twitch.tv/${c.slug}`,
        country: countryObj.code
      });
    }
  }

  // 3. Trích xuất VODs (Video đã live) từ Game / Category
  if (data?.game?.videos?.edges) {
    for (const edge of data.game.videos.edges) {
      const v = edge?.node;
      if (!v?.id) continue;
      if (!results.some(r => r.id === v.id && r.actualCategory === (v.game?.name || data.game.name))) {
        results.push({
          id: v.id,
          type: 'vod',
          isLive: false,
          isPastBroadcast: true,
          broadcastType: v.broadcastType,
          title: v.title || 'Twitch Video (Đã live)',
          broadcaster: v.owner?.displayName || v.owner?.login || 'Streamer',
          broadcasterLogin: v.owner?.login || '',
          game: v.game?.name || data.game.name || targetCategory,
          actualCategory: v.game?.name || data.game.name,
          durationSeconds: v.lengthSeconds || 0,
          formattedDuration: formatDuration(v.lengthSeconds || 0),
          viewCount: v.viewCount || 0,
          createdAt: v.createdAt,
          thumbnailUrl: v.previewThumbnailURL,
          url: `https://www.twitch.tv/videos/${v.id}`,
          country: countryObj.code
        });
      }
    }
  }

  // 4. Trích xuất Clips từ Game / Category
  if (data?.game?.clips?.edges) {
    for (const edge of data.game.clips.edges) {
      const c = edge?.node;
      if (!c?.slug) continue;
      if (!results.some(r => r.id === c.slug && r.actualCategory === data.game.name)) {
        results.push({
          id: c.slug,
          type: 'clip',
          isLive: false,
          isPastBroadcast: false,
          title: c.title || 'Twitch Clip',
          broadcaster: c.broadcaster?.displayName || c.broadcaster?.login || 'Streamer',
          broadcasterLogin: c.broadcaster?.login || '',
          game: data.game.name || targetCategory,
          actualCategory: data.game.name,
          durationSeconds: c.durationSeconds || 0,
          formattedDuration: formatDuration(c.durationSeconds || 0),
          viewCount: c.viewCount || 0,
          createdAt: c.createdAt,
          thumbnailUrl: c.thumbnailURL,
          url: `https://clips.twitch.tv/${c.slug}`,
          country: countryObj.code
        });
      }
    }
  }

  // 5. Trích xuất VODs (Video đã live) từ các Top Broadcaster theo Quốc gia / Toàn cầu
  if (data?.streams?.edges) {
    for (const s of data.streams.edges) {
      const bc = s?.node?.broadcaster;
      if (!bc) continue;
      const sLang = (bc?.broadcastSettings?.language || '').toLowerCase();

      // Nếu người dùng chọn quốc gia cụ thể, chỉ lấy broadcaster trùng ngôn ngữ
      if (country !== 'all') {
        const matchesLang = countryObj.langs && countryObj.langs.some(l => sLang.includes(l));
        if (!matchesLang) continue;
      }

      // Trích xuất các video đã live của streamer này
      if (bc?.videos?.edges) {
        for (const vEdge of bc.videos.edges) {
          const v = vEdge?.node;
          if (!v?.id) continue;
          if (!results.some(r => r.id === v.id && r.actualCategory === v.game?.name)) {
            results.push({
              id: v.id,
              type: 'vod',
              isLive: false,
              isPastBroadcast: true,
              broadcastType: v.broadcastType,
              title: v.title || bc.broadcastSettings?.title || 'Twitch Video (Đã live)',
              broadcaster: bc.displayName || bc.login,
              broadcasterLogin: bc.login,
              game: v.game?.name || bc.broadcastSettings?.game?.name || 'Twitch',
              actualCategory: v.game?.name,
              durationSeconds: v.lengthSeconds || 0,
              formattedDuration: formatDuration(v.lengthSeconds || 0),
              viewCount: v.viewCount || 0,
              createdAt: v.createdAt,
              thumbnailUrl: v.previewThumbnailURL,
              url: `https://www.twitch.tv/videos/${v.id}`,
              country: sLang || countryObj.code
            });
          }
        }
      }
    }
  }

  // ==================== BỘ LỌC NÂNG CAO ====================
  // Đảm bảo chỉ hiển thị các video đã live hoặc clip, KHÔNG hiển thị đang live
  let filtered = results.filter(item => !item.isLive && item.type !== 'live' && includeResult(item));
  if (gamesOnly === true) {
    filtered = filtered.filter(item => GAME_CATEGORY_NAMES.has(item.actualCategory?.trim().toLowerCase()));
  }
  if (category && category !== 'all') {
    const selectedCategory = targetCategory.toLowerCase();
    filtered = filtered.filter(item => item.actualCategory?.trim().toLowerCase() === selectedCategory);
  }
  if (channelOnly) {
    const login = channelMatch[1].toLowerCase();
    filtered = filtered.filter(item => item.broadcasterLogin?.toLowerCase() === login);
  }

  // Lọc theo loại video
  if (archivesOnly) {
    filtered = filtered.filter(item => item.type === 'vod' && item.broadcastType === 'ARCHIVE');
  } else if (videoType === 'vod') {
    filtered = filtered.filter(item => item.type === 'vod');
  } else if (videoType === 'clip') {
    filtered = filtered.filter(item => item.type === 'clip');
  }

  // YÊU CẦU 3: LỌC THEO KHOẢNG THỜI GIAN (Between: Min -> Max)
  const minSec = parseTimeToSeconds(minDuration || durationFrom || 0);
  const maxSec = parseTimeToSeconds(maxDuration || durationTo || 0);

  if (minSec > 0) {
    filtered = filtered.filter(item => item.durationSeconds >= minSec);
  }
  if (maxSec > 0) {
    filtered = filtered.filter(item => item.durationSeconds <= maxSec);
  }

  // Tương thích ngược với hoursFilter nếu không truyền min/max
  if (hoursFilter && hoursFilter !== 'all' && minSec === 0 && maxSec === 0) {
    if (hoursFilter === 'lt_30m') {
      filtered = filtered.filter(item => item.durationSeconds < 1800); // < 30 phút
    } else if (hoursFilter === 'gt_30m') {
      filtered = filtered.filter(item => item.durationSeconds >= 1800); // > 30 phút
    } else if (hoursFilter === 'lt_1') {
      filtered = filtered.filter(item => item.durationSeconds < 3600); // < 1 giờ
    } else if (hoursFilter === 'gt_1') {
      filtered = filtered.filter(item => item.durationSeconds >= 3600); // > 1 giờ
    } else if (hoursFilter === 'lt_2') {
      filtered = filtered.filter(item => item.durationSeconds < 7200); // < 2 giờ
    } else if (hoursFilter === 'gt_2') {
      filtered = filtered.filter(item => item.durationSeconds >= 7200); // > 2 giờ
    } else if (hoursFilter === 'lt_4') {
      filtered = filtered.filter(item => item.durationSeconds < 14400); // < 4 giờ
    } else if (hoursFilter === 'gt_4') {
      filtered = filtered.filter(item => item.durationSeconds >= 14400); // > 4 giờ
    } else if (hoursFilter === 'gt_8') {
      filtered = filtered.filter(item => item.durationSeconds >= 28800); // > 8 giờ
    }
  }

  // Lọc từ khóa bổ sung nếu có
  if (searchQuery && (selectedStreamer || (!channelOnly && searchQuery !== targetCategory))) {
    const qLower = searchQuery.toLowerCase();
    filtered = filtered.filter(item =>
      item.title.toLowerCase().includes(qLower) ||
      item.broadcaster.toLowerCase().includes(qLower) ||
      item.game.toLowerCase().includes(qLower)
    );
  }

  // YÊU CẦU: HIỂN THỊ CÁC VIDEO ĐÃ LIVE (Ưu tiên VODs trước clips, sau đó sắp xếp theo tiêu chí chọn)
  filtered.sort((a, b) => {
    // 1. Luôn ưu tiên video đã live (VOD / Past Broadcasts) lên trước clips
    if (a.type === 'vod' && b.type !== 'vod') return -1;
    if (a.type !== 'vod' && b.type === 'vod') return 1;

    // 2. Tiếp theo sắp xếp theo tiêu chí người dùng chọn
    if (sortBy === 'recent') {
      return new Date(b.createdAt) - new Date(a.createdAt);
    } else if (sortBy === 'duration_desc') {
      return b.durationSeconds - a.durationSeconds;
    } else if (sortBy === 'duration_asc') {
      return a.durationSeconds - b.durationSeconds;
    } else {
      // 'views' hoặc mặc định: Ưu tiên video được xem nhiều nhất
      return (b.viewCount || 0) - (a.viewCount || 0);
    }
  });

  const unique = new Map();
  for (const item of filtered) {
    const key = `${item.type}:${item.id}`;
    if (!unique.has(key)) unique.set(key, item);
  }
  return {
    items: [...unique.values()].slice(0, limit),
    totalCount: unique.size,
    popularCategories: POPULAR_CATEGORIES,
    countryOptions: COUNTRY_OPTIONS,
    activeCountry: countryObj
  };
}

function formatDuration(seconds) {
  const sec = Math.floor(seconds || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;

  if (h > 0) {
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

function parseTimeToSeconds(timeStr) {
  if (!timeStr) return 0;
  if (typeof timeStr === 'number') return timeStr;

  const parts = timeStr.toString().trim().split(':').map(p => parseFloat(p) || 0);
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  } else if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  } else if (parts.length === 1) {
    return parts[0];
  }
  return 0;
}

module.exports = {
  parseTwitchUrl,
  getClipInfo,
  getVodInfo,
  getChannelLatestVod,
  getLiveChannelInfo,
  getLiveStreamAccessToken,
  parseSubPlaylistSegments,
  searchTwitchVideosAndClips,
  formatDuration,
  parseTimeToSeconds,
  POPULAR_CATEGORIES,
  GAME_CATEGORIES,
  COUNTRY_OPTIONS
};
