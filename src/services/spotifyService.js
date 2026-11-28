const axios = require('axios');
const fetch = global.fetch;
const spotifyUrlInfo = require('spotify-url-info')(fetch);

const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const MAX_PAGES = 50; // Tope de seguridad (hasta 5.000 tracks en playlists)

let cachedToken = null;
let tokenExpiresAt = 0;
let pendingTokenPromise = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Obtiene un Access Token de Spotify mediante Client Credentials Flow,
 * reutilizándolo en memoria hasta 60s antes de su vencimiento.
 */
const getAccessToken = async () => {
  if (cachedToken && Date.now() < tokenExpiresAt) {
    return cachedToken;
  }

  if (pendingTokenPromise) {
    return pendingTokenPromise;
  }

  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error('MISSING_SPOTIFY_CREDENTIALS');
  }

  pendingTokenPromise = (async () => {
    try {
      const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
      const response = await axios.post(
        SPOTIFY_TOKEN_URL,
        'grant_type=client_credentials',
        {
          headers: {
            Authorization: `Basic ${credentials}`,
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          timeout: 10000
        }
      );

      cachedToken = response.data.access_token;
      const ttlMs = Math.max((response.data.expires_in - 60) * 1000, 30000);
      tokenExpiresAt = Date.now() + ttlMs;
      return cachedToken;
    } finally {
      pendingTokenPromise = null;
    }
  })();

  return pendingTokenPromise;
};

/**
 * Ejecuta un GET contra la API de Spotify manejando expiración de token (401)
 * y rate limits (429 Retry-After). Si recibe userToken, lo prioriza sobre el token de app.
 */
const spotifyGet = async (url, params = {}, userToken = null, attempt = 0) => {
  const token = userToken || await getAccessToken();

  try {
    const response = await axios.get(url, {
      headers: { Authorization: `Bearer ${token}` },
      params,
      timeout: 15000
    });
    return response.data;
  } catch (error) {
    const status = error.response?.status;

    if (status === 401) {
      if (userToken) {
        const authError = new Error('SPOTIFY_USER_TOKEN_EXPIRED');
        authError.status = 401;
        throw authError;
      }
      if (attempt < 1) {
        cachedToken = null;
        tokenExpiresAt = 0;
        return spotifyGet(url, params, null, attempt + 1);
      }
    }

    if (status === 429 && attempt < 2) {
      const retryAfterSec = Number(error.response.headers?.['retry-after'] || 1);
      const waitMs = Math.min(Math.max(retryAfterSec, 1), 10) * 1000;
      await sleep(waitMs);
      return spotifyGet(url, params, userToken, attempt + 1);
    }

    throw error;
  }
};

const formatArtists = (artists) => {
  if (!Array.isArray(artists) || artists.length === 0) return 'Desconocido';
  return artists.map((a) => a.name).filter(Boolean).join(', ') || 'Desconocido';
};

/**
 * Pagina todos los tracks de una playlist preservando el índice real (1-based)
 * antes de filtrar items nulos, locales o duplicados.
 */
const fetchAllPlaylistTracks = async (playlistId, userToken = null) => {
  const tracks = [];
  const seenIds = new Set();
  const limit = 100;
  let offset = 0;
  let page = 0;
  let hasNext = true;

  while (hasNext && page < MAX_PAGES) {
    const data = await spotifyGet(`${SPOTIFY_API_BASE}/playlists/${playlistId}/items`, {
      limit,
      offset
    }, userToken);

    const items = Array.isArray(data.items) ? data.items : [];

    items.forEach((item, idx) => {
      const trackNumber = offset + idx + 1;
      const track = item?.item || item?.track;

      if (!item || item.is_local || !track || !track.id) return;
      if (track.type && track.type !== 'track') return;
      if (seenIds.has(track.id)) return;

      seenIds.add(track.id);
      tracks.push({
        id: track.id,
        trackNumber,
        title: track.name,
        artist: formatArtists(track.artists),
        cover_url: track.album?.images?.[0]?.url || null,
        preview_url: track.preview_url || null
      });
    });

    hasNext = Boolean(data.next) && items.length > 0;
    offset += items.length;
    page += 1;
  }

  return tracks;
};

/**
 * Pagina todos los tracks de un álbum (límite máximo de Spotify: 50 por página).
 */
const fetchAllAlbumTracks = async (albumId, userToken = null) => {
  const album = await spotifyGet(`${SPOTIFY_API_BASE}/albums/${albumId}`, {}, userToken);
  const albumCover = album.images?.[0]?.url || null;

  const tracks = [];
  const seenIds = new Set();
  const limit = 50;
  let offset = 0;
  let page = 0;
  let hasNext = true;

  while (hasNext && page < MAX_PAGES) {
    const data = page === 0 && album.tracks
      ? album.tracks
      : await spotifyGet(`${SPOTIFY_API_BASE}/albums/${albumId}/tracks`, { limit, offset }, userToken);

    const items = Array.isArray(data.items) ? data.items : [];

    items.forEach((track, idx) => {
      const trackNumber = offset + idx + 1;
      if (!track || !track.id) return;
      if (seenIds.has(track.id)) return;

      seenIds.add(track.id);
      tracks.push({
        id: track.id,
        trackNumber,
        title: track.name,
        artist: formatArtists(track.artists),
        cover_url: albumCover,
        preview_url: track.preview_url || null
      });
    });

    hasNext = Boolean(data.next) && items.length > 0;
    offset += items.length;
    page += 1;
  }

  return tracks;
};

/**
 * Fallback mediante scraping público (limitado a 100 tracks por Spotify)
 * para playlists editoriales restringidas en la Web API o ausencia de credenciales.
 */
const fetchViaScrapingFallback = async (playlistId, type) => {
  const url = `https://open.spotify.com/${type}/${playlistId}`;
  const scrapedTracks = await spotifyUrlInfo.getTracks(url);

  if (!scrapedTracks || scrapedTracks.length === 0) {
    return [];
  }

  const seenIds = new Set();
  const tracks = [];

  scrapedTracks.forEach((track, idx) => {
    const trackNumber = idx + 1;
    const id = track.uri ? track.uri.split(':')[2] : `track-${idx}`;
    if (!id || seenIds.has(id)) return;

    seenIds.add(id);
    tracks.push({
      id,
      trackNumber,
      title: track.name,
      artist: track.artist || (track.artists ? track.artists[0]?.name : 'Desconocido'),
      cover_url: track.cover || track.thumbnail || null,
      preview_url: track.previewUrl || null
    });
  });

  return tracks;
};

const getPlaylistTracks = async (playlistId, type = 'playlist', userToken = null) => {
  try {
    const tracks = type === 'album'
      ? await fetchAllAlbumTracks(playlistId, userToken)
      : await fetchAllPlaylistTracks(playlistId, userToken);

    if (tracks.length === 0) {
      throw new Error('La playlist está vacía o no contiene canciones disponibles.');
    }

    return tracks;
  } catch (error) {
    if (error.message === 'SPOTIFY_USER_TOKEN_EXPIRED') {
      const expiredErr = new Error('Tu sesión de Spotify expiró. Volvé a conectar tu cuenta para cargar la playlist.');
      expiredErr.code = 'SPOTIFY_USER_TOKEN_EXPIRED';
      throw expiredErr;
    }

    const status = error.response?.status;
    const shouldFallback =
      error.message === 'MISSING_SPOTIFY_CREDENTIALS' ||
      status === 401 ||
      status === 403 ||
      status === 404;

    if (shouldFallback) {
      try {
        console.warn(`Usando fallback de scraping para ${type}/${playlistId} (motivo: ${error.message})`);
        const fallbackTracks = await fetchViaScrapingFallback(playlistId, type);
        if (fallbackTracks.length > 0) {
          return fallbackTracks;
        }
      } catch (fallbackError) {
        console.error('Error en fallback de scraping:', fallbackError.message);
      }
    }

    console.error('Error fetching playlist tracks:', error.response?.data || error.message);
    throw new Error('No se pudo obtener la playlist. Asegurate de que sea 100% pública y copiada correctamente.');
  }
};

module.exports = {
  getPlaylistTracks
};
