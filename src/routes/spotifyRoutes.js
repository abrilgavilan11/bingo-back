const express = require('express');
const router = express.Router();
const spotifyController = require('../controllers/spotifyController');

// GET /api/spotify/login & /callback
router.get('/login', spotifyController.login);
router.get('/callback', spotifyController.callback);

// POST /api/spotify/playlist
router.post('/playlist', spotifyController.getPlaylist);

module.exports = router;
