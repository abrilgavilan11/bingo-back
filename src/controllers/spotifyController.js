const axios = require('axios');
const spotifyService = require('../services/spotifyService');

const SPOTIFY_AUTH_URL = 'https://accounts.spotify.com/authorize';
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const OAUTH_SCOPES = 'playlist-read-private playlist-read-collaborative';

const getRedirectUri = (req) => {
  if (process.env.SPOTIFY_REDIRECT_URI) {
    return process.env.SPOTIFY_REDIRECT_URI;
  }
  const proto = req.get('x-forwarded-proto') || req.protocol;
  return `${proto}://${req.get('host')}/api/spotify/callback`;
};

const getSafeFrontendOrigin = (origin) => {
  if (process.env.FRONTEND_URL) {
    return process.env.FRONTEND_URL.replace(/\/+$/, '');
  }
  if (origin && /^https?:\/\/[^/]+$/i.test(origin)) {
    return origin;
  }
  return 'http://localhost:5173';
};

const login = (req, res) => {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  if (!clientId) {
    return res.status(500).json({ error: 'SPOTIFY_CLIENT_ID no está configurado en el servidor.' });
  }

  const redirectUri = getRedirectUri(req);
  const frontendOrigin = getSafeFrontendOrigin(req.query.frontend_origin);
  const state = Buffer.from(JSON.stringify({ frontendOrigin })).toString('base64url');

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: OAUTH_SCOPES,
    state
  });

  res.redirect(`${SPOTIFY_AUTH_URL}?${params.toString()}`);
};

const callback = async (req, res) => {
  const { code, error, state } = req.query;

  let frontendOrigin = getSafeFrontendOrigin();
  if (state) {
    try {
      const parsed = JSON.parse(Buffer.from(state, 'base64url').toString('utf8'));
      frontendOrigin = getSafeFrontendOrigin(parsed.frontendOrigin);
    } catch {
      // Ignorar state malformado y usar fallback
    }
  }

  if (error || !code) {
    return res.redirect(`${frontendOrigin}/#spotify_error=${encodeURIComponent(error || 'access_denied')}`);
  }

  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  const redirectUri = getRedirectUri(req);

  try {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri
    });

    const response = await axios.post(SPOTIFY_TOKEN_URL, body.toString(), {
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      timeout: 10000
    });

    const { access_token, expires_in } = response.data;
    return res.redirect(
      `${frontendOrigin}/#spotify_token=${encodeURIComponent(access_token)}&expires_in=${encodeURIComponent(expires_in || 3600)}`
    );
  } catch (err) {
    console.error('Error en callback OAuth de Spotify:', err.response?.data || err.message);
    return res.redirect(`${frontendOrigin}/#spotify_error=token_exchange_failed`);
  }
};

const getPlaylist = async (req, res) => {
  const { url, accessToken } = req.body;
  const headerToken = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7)
    : null;
  const userToken = accessToken || headerToken || null;

  if (!url) {
    return res.status(400).json({ error: 'Playlist URL is required' });
  }

  const match = url.match(/(playlist|album)\/([a-zA-Z0-9]{22})/);
  const type = match ? match[1] : null;
  const playlistId = match ? match[2] : null;

  if (!playlistId) {
    return res.status(400).json({ error: 'La URL no es válida. Debe ser un link de una Playlist o un Álbum de Spotify.' });
  }

  try {
    const tracks = await spotifyService.getPlaylistTracks(playlistId, type, userToken);

    res.json({
      success: true,
      playlistId,
      totalTracks: tracks.length,
      tracks
    });
  } catch (error) {
    const status = error.code === 'SPOTIFY_USER_TOKEN_EXPIRED' ? 401 : 500;
    res.status(status).json({ error: error.message, code: error.code });
  }
};

module.exports = {
  login,
  callback,
  getPlaylist
};
