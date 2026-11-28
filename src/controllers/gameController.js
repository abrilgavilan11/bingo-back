const Game = require('../models/Game');

const generateId = () => Math.random().toString(36).substring(2, 9);

const createGameSession = async (req, res) => {
  try {
    const { cards, gridSize } = req.body;
    if (!cards || !Array.isArray(cards)) {
      return res.status(400).json({ error: 'Valid cards array is required' });
    }

    const gameId = generateId();
    const newGame = new Game({
      gameId,
      cards,
      nextCardIndex: 0,
      gridSize,
      playedTracks: [],
      winners: []
    });

    await newGame.save();
    res.json({ success: true, gameId });
  } catch (error) {
    console.error('Error creating game session:', error);
    res.status(500).json({ error: 'Error creating game session' });
  }
};

const getCard = async (req, res) => {
  try {
    const { gameId, cardId } = req.params;

    const game = await Game.findOne({ gameId });
    if (!game) {
      return res.status(404).json({ error: 'Sesión de juego no encontrada o expirada.' });
    }

    const card = game.cards.find(c => c.id === cardId);
    if (!card) {
      return res.status(404).json({ error: 'Cartón no encontrado.' });
    }

    res.json({ success: true, card, gridSize: game.gridSize });
  } catch (error) {
    console.error('Error getting card:', error);
    res.status(500).json({ error: 'Error getting card' });
  }
};

const claimCard = async (req, res) => {
  try {
    const { gameId } = req.params;

    // Incremento atómico a nivel de documento: new:false devuelve el índice previo exclusivo para este request
    const game = await Game.findOneAndUpdate(
      { gameId, $expr: { $lt: ['$nextCardIndex', { $size: '$cards' }] } },
      { $inc: { nextCardIndex: 1 } },
      { new: false }
    );

    if (!game) {
      const exists = await Game.exists({ gameId });
      if (!exists) {
        return res.status(404).json({ error: 'Sesión de juego no encontrada o expirada.' });
      }
      return res.status(409).json({
        error: '¡Todos los cartones de esta sala ya fueron asignados! Pedile al animador que habilite más.'
      });
    }

    const claimedIndex = game.nextCardIndex || 0;
    const card = game.cards[claimedIndex];
    const totalCards = game.cards.length;
    const claimedCount = Math.min(claimedIndex + 1, totalCards);

    const io = req.app.get('io');
    if (io) {
      io.to(gameId).emit('card-claimed', { claimedCount, totalCards });
    }

    res.json({
      success: true,
      cardId: card.id,
      gridSize: game.gridSize
    });
  } catch (error) {
    console.error('Error claiming card:', error);
    res.status(500).json({ error: 'Error asignando cartón' });
  }
};

const getGameState = async (gameId) => {
  try {
    const game = await Game.findOne({ gameId });
    if (!game) return null;
    const cardsCount = game.cards.length;
    return {
      playedTracks: game.playedTracks,
      winners: game.winners,
      gridSize: game.gridSize,
      cardsCount,
      claimedCount: Math.min(game.nextCardIndex || 0, cardsCount)
    };
  } catch (error) {
    console.error('Error getting game state:', error);
    return null;
  }
};

const addPlayedTrack = async (gameId, track) => {
  try {
    await Game.updateOne(
      { gameId, 'playedTracks.id': { $ne: track.id } },
      { $push: { playedTracks: { $each: [track], $position: 0 } } }
    );
  } catch (error) {
    console.error('Error adding played track:', error);
  }
};

const addWinner = async (gameId, winnerData) => {
  try {
    const game = await Game.findOne({ gameId });
    if (!game) {
      console.log('Game not found:', gameId);
      return false;
    }

    const winnersOfType = game.winners.filter(w => w.type === winnerData.type);
    
    const existingWinnerIndex = game.winners.findIndex(w => w.type === winnerData.type && w.cardId === winnerData.cardId);
    if (existingWinnerIndex !== -1) {
      if (game.winners[existingWinnerIndex].playerName === 'Desconocido' && winnerData.playerName !== 'Desconocido') {
        game.winners[existingWinnerIndex].playerName = winnerData.playerName;
        await game.save();
        console.log('Updated Desconocido to real player name:', winnerData.playerName);
        return true; 
      }
      console.log('Already won this type:', winnerData);
      return false;
    }

    let canWin = false;
    if (winnerData.type === 'LÍNEA' && winnersOfType.length < 2) {
      canWin = true;
    } else if (winnerData.type === 'BINGO' && winnersOfType.length < 1) {
      canWin = true;
    }

    if (canWin) {
      game.winners.push(winnerData);
      await game.save();
      console.log('Winner added successfully:', winnerData);
      return true; 
    }
    
    console.log('Cannot win, limits reached for type:', winnerData.type);
    return false;
  } catch (error) {
    console.error('Error adding winner:', error);
    return false;
  }
};

const registerPlayerName = async (gameId, cardId, playerName) => {
  try {
    const cleanName = typeof playerName === 'string' ? playerName.trim() : '';
    if (!cleanName || cleanName === 'Desconocido') return [];

    await Game.updateOne(
      { gameId, 'cards.id': cardId },
      { $set: { 'cards.$.playerName': cleanName } }
    );

    // Si este cartón ya había ganado como 'Desconocido' antes de registrarse, actualizarlo
    const game = await Game.findOne({ gameId });
    if (!game) return [];

    const updatedWinners = [];
    let modified = false;

    game.winners.forEach((winner) => {
      if (winner.cardId === cardId && winner.playerName === 'Desconocido') {
        winner.playerName = cleanName;
        updatedWinners.push({
          type: winner.type,
          cardId: winner.cardId,
          playerName: winner.playerName,
          lineType: winner.lineType
        });
        modified = true;
      }
    });

    if (modified) {
      await game.save();
    }

    return updatedWinners;
  } catch (error) {
    console.error('Error registering player name:', error);
    return [];
  }
};

const clearWinners = async (gameId) => {
  try {
    await Game.updateOne({ gameId }, { $set: { winners: [] } });
    return true;
  } catch (error) {
    console.error('Error clearing winners:', error);
    return false;
  }
};

const WINNING_LINES = {
  9: [
    [0,1,2], [3,4,5], [6,7,8], 
    [0,3,6], [1,4,7], [2,5,8], 
    [0,4,8], [2,4,6]           
  ],
  16: [
    [0,1,2,3], [4,5,6,7], [8,9,10,11], [12,13,14,15],
    [0,4,8,12], [1,5,9,13], [2,6,10,14], [3,7,11,15],
    [0,5,10,15], [3,6,9,12]                           
  ]
};

const getLineType = (index, size) => {
  const is4x4 = size === 16;
  if (is4x4) {
    if (index < 4) return 'Horizontal';
    if (index < 8) return 'Vertical';
    return 'Diagonal';
  } else {
    if (index < 3) return 'Horizontal';
    if (index < 6) return 'Vertical';
    return 'Diagonal';
  }
};

const checkAutoWinners = async (gameId, logFunc = console.log) => {
  try {
    logFunc(`[checkAutoWinners] Empezando revisión para gameId: ${gameId}`);
    const game = await Game.findOne({ gameId });
    if (!game) {
      logFunc(`[checkAutoWinners] ERROR: No se encontró el juego ${gameId}`);
      return [];
    }
    
    logFunc(`[checkAutoWinners] Cartones en el juego: ${game.cards.length}`);
    const playedTrackIds = new Set(game.playedTracks.map(t => t.id));
    logFunc(`[checkAutoWinners] Canciones jugadas: ${playedTrackIds.size}`);
    
    const newWinners = [];

    const lineaWinners = game.winners.filter(w => w.type === 'LÍNEA');
    const bingoWinners = game.winners.filter(w => w.type === 'BINGO');
    
    logFunc(`[checkAutoWinners] Ganadores actuales -> Líneas: ${lineaWinners.length}, Bingos: ${bingoWinners.length}`);
    
    for (const card of game.cards) {
      const size = card.tracks.length;
      const lines = WINNING_LINES[size];
      if (!lines) {
         logFunc(`[checkAutoWinners] ERROR: WINNING_LINES no definido para tamaño ${size}`);
         continue;
      }
      
      const markedIndices = new Set();
      card.tracks.forEach((track, idx) => {
        if (playedTrackIds.has(track.id)) {
          markedIndices.add(idx);
        }
      });

      const isBingoWinnerAlready = bingoWinners.some(w => w.cardId === card.id);
      const bingoCount = bingoWinners.length + newWinners.filter(w => w.type === 'BINGO').length;
      if (!isBingoWinnerAlready && bingoCount < 1) {
        let isFull = true;
        for (let i = 0; i < size; i++) {
          if (!markedIndices.has(i)) {
            isFull = false;
            break;
          }
        }
        if (isFull) {
          const ownerName = card.playerName || 'Desconocido';
          logFunc(`[checkAutoWinners] BINGO detectado para cartón ${card.id} (${ownerName})`);
          const bingoWinner = { type: 'BINGO', cardId: card.id, playerName: ownerName, lineType: null };
          game.winners.push(bingoWinner);
          newWinners.push(bingoWinner);
        }
      }

      const isLineaWinnerAlready = lineaWinners.some(w => w.cardId === card.id);
      const lineaCount = lineaWinners.length + newWinners.filter(w => w.type === 'LÍNEA').length;
      if (!isLineaWinnerAlready && lineaCount < 2) {
        let wonLine = false;
        let wonLineIndex = -1;
        lines.forEach((line, index) => {
          if (!wonLine) {
            const isLineComplete = line.every(idx => markedIndices.has(idx));
            if (isLineComplete) {
              wonLine = true;
              wonLineIndex = index;
            }
          }
        });
        
        if (wonLine) {
          const lineType = getLineType(wonLineIndex, size);
          const ownerName = card.playerName || 'Desconocido';
          logFunc(`[checkAutoWinners] LÍNEA detectada para cartón ${card.id} (${ownerName}, Tipo: ${lineType})`);
          const lineaWinner = { type: 'LÍNEA', cardId: card.id, playerName: ownerName, lineType };
          game.winners.push(lineaWinner);
          newWinners.push(lineaWinner);
        }
      }
    }
    
    if (newWinners.length > 0) {
      logFunc(`[checkAutoWinners] Guardando ${newWinners.length} nuevos ganadores en DB...`);
      await Game.updateOne(
        { gameId },
        { $push: { winners: { $each: newWinners } } }
      );
      logFunc(`[checkAutoWinners] Guardado exitoso.`);
    } else {
      logFunc(`[checkAutoWinners] Ningún ganador nuevo en esta ronda.`);
    }
    
    return newWinners;
  } catch (error) {
    logFunc(`[checkAutoWinners] CATCH ERROR: ${error.message}`);
    console.error('Error auto checking winners:', error);
    return [];
  }
};

module.exports = {
  createGameSession,
  claimCard,
  getCard,
  getGameState,
  addPlayedTrack,
  addWinner,
  registerPlayerName,
  clearWinners,
  checkAutoWinners
};
