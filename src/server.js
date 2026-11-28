const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
require('dotenv').config();

const spotifyRoutes = require('./routes/spotifyRoutes');
const gameRoutes = require('./routes/gameRoutes');
const gameController = require('./controllers/gameController');
const Game = require('./models/Game');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});
app.set('io', io);

const PORT = process.env.PORT || 3001;

if (process.env.MONGODB_URI) {
  mongoose.connect(process.env.MONGODB_URI)
    .then(() => console.log('Conectado a MongoDB Atlas'))
    .catch(err => console.error('Error conectando a MongoDB:', err));
} else {
  console.warn('ADVERTENCIA: No se encontró MONGODB_URI en .env. El backend no se conectará a la base de datos.');
}

app.use(cors());
app.use(express.json());

app.get('/', (req, res) => {
  res.json({ status: 'API Bingo Musical funcionando' });
});

app.use('/api/spotify', spotifyRoutes);
app.use('/api/game', gameRoutes);

io.on('connection', (socket) => {
  console.log('Usuario conectado:', socket.id);

  socket.on('join-room', async (gameId) => {
    socket.join(gameId);
    console.log(`Socket ${socket.id} unido a sala ${gameId}`);
    
    const state = await gameController.getGameState(gameId);
    if (state) {
      socket.emit('sync-state', state);
    }
  });

  socket.on('register-player', async ({ gameId, cardId, playerName }) => {
    if (!gameId || !cardId || !playerName) return;
    const updatedWinners = await gameController.registerPlayerName(gameId, cardId, playerName);
    updatedWinners.forEach((winner) => {
      io.to(gameId).emit('winner-alert', winner);
    });
  });

  socket.on('draw-song', async ({ gameId, track }) => {
    io.to(gameId).emit('debug-log', `[Server] draw-song event received: ${track.title}`);
    await gameController.addPlayedTrack(gameId, track);
    io.to(gameId).emit('next-song', track);

    const newWinners = await gameController.checkAutoWinners(gameId, (msg) => {
      console.log(msg);
      io.to(gameId).emit('debug-log', msg);
    });
    
    io.to(gameId).emit('debug-log', `[Server] checkAutoWinners completed. Found ${newWinners.length} new winners.`);
    
    newWinners.forEach(winner => {
      io.to(gameId).emit('winner-alert', winner);
    });
  });

  socket.on('line-bingo', async ({ gameId, cardId, playerName, lineType }) => {
    const winner = { type: 'LÍNEA', cardId, playerName, lineType };
    const success = await gameController.addWinner(gameId, winner);
    if (success) {
      io.to(gameId).emit('winner-alert', winner);
    }
  });

  socket.on('full-bingo', async ({ gameId, cardId, playerName }) => {
    const winner = { type: 'BINGO', cardId, playerName };
    const success = await gameController.addWinner(gameId, winner);
    if (success) {
      io.to(gameId).emit('winner-alert', winner);
    }
  });

  socket.on('restart-game', async (data) => {
    const gameId = typeof data === 'string' ? data : data.gameId;
    const newCards = typeof data === 'object' ? data.newCards : null;

    await gameController.clearWinners(gameId);
    
    const game = await Game.findOne({ gameId });
    if (game) {
      game.playedTracks = [];
      game.nextCardIndex = 0;
      if (newCards && newCards.length > 0) {
        game.cards = newCards;
      }
      await game.save();
      io.to(gameId).emit('card-claimed', { claimedCount: 0, totalCards: game.cards.length });
    }
    io.to(gameId).emit('restarted-game');
  });

  socket.on('disconnect', () => {
    console.log('Usuario desconectado:', socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
