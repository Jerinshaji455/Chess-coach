/* global Chess, PIECE_IMAGES */
(function () {
  const LEVELS = {
    beginner:     { label: "Beginner (~400)",     skill: 0,  depth: 1,  movetime: 80,   blunderRate: 0.30 },
    casual:       { label: "Casual (~800)",       skill: 2,  depth: 3,  movetime: 150,  blunderRate: 0.12 },
    intermediate: { label: "Intermediate (~1200)",skill: 6,  depth: 6,  movetime: 300,  blunderRate: 0.0 },
    club:         { label: "Club (~1600)",        skill: 11, depth: 10, movetime: 500,  blunderRate: 0.0 },
    master:       { label: "Master (~2000)",      skill: 16, depth: 13, movetime: 800,  blunderRate: 0.0 },
    grandmaster:  { label: "Grandmaster (2500+)", skill: 20, depth: 16, movetime: 1200, blunderRate: 0.0 }
  };

  const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

  // DOM
  const boardEl = document.getElementById("chessboard");
  const arrowLayer = document.getElementById("arrowLayer");
  const evalFill = document.getElementById("evalFill");
  const evalScoreEl = document.getElementById("evalScore");
  const statusDot = document.getElementById("engineStatusDot");
  const gameStatusText = document.getElementById("gameStatusText");
  const engineMeta = document.getElementById("engineMeta");
  const suggestionsList = document.getElementById("suggestionsList");
  const moveListEl = document.getElementById("moveList");
  const moveQualityBadge = document.getElementById("moveQualityBadge");
  const coachFeedbackText = document.getElementById("coachFeedbackText");
  const levelLabel = document.getElementById("levelLabel");

  const modeCoachBtn = document.getElementById("modeCoachBtn");
  const modePlayBtn = document.getElementById("modePlayBtn");
  const playControls = document.getElementById("playControls");
  const coachControls = document.getElementById("coachControls");
  const sideSelect = document.getElementById("sideSelect");
  const levelSelect = document.getElementById("levelSelect");
  const hintsInPlayToggle = document.getElementById("hintsInPlayToggle");
  const multiPvSelect = document.getElementById("multiPvSelect");
  const depthSelect = document.getElementById("depthSelect");
  const arrowsToggle = document.getElementById("arrowsToggle");

  const newGameBtn = document.getElementById("newGameBtn");
  const undoBtn = document.getElementById("undoBtn");
  const flipBtn = document.getElementById("flipBtn");
  const copyFenBtn = document.getElementById("copyFenBtn");
  const loadFenBtn = document.getElementById("loadFenBtn");

  const topPlayerBadge = document.getElementById("topPlayerBadge");
  const topPlayerName = document.getElementById("topPlayerName");
  const topCaptured = document.getElementById("topCaptured");
  const bottomPlayerBadge = document.getElementById("bottomPlayerBadge");
  const bottomPlayerName = document.getElementById("bottomPlayerName");
  const bottomCaptured = document.getElementById("bottomCaptured");

  const promoModal = document.getElementById("promoModal");
  const promoChoices = document.getElementById("promoChoices");
  const fenModal = document.getElementById("fenModal");
  const fenInput = document.getElementById("fenInput");
  const fenError = document.getElementById("fenError");
  const cancelFenBtn = document.getElementById("cancelFenBtn");
  const confirmFenBtn = document.getElementById("confirmFenBtn");

  // Game & UI state
  let game = new Chess();
  let mode = "coach"; // "coach" | "play"
  let humanColor = "w";
  let flipped = false;
  let selectedSquare = null;
  let legalTargets = [];
  let lastMove = null;
  let pendingPromotion = null;
  let hoveredArrow = null;

  // Snapshots for move-by-move navigation & coach evaluation
  let snapshots = []; // [{ fen, san, from, to, evalCpSideToMove, bestSan, bestUci }]
  let viewIndex = -1; // -1 means live (latest)

  // Engine state
  let sfWorker = null;
  let sfReady = false;
  let activeJob = null; // { id, type: "analyze"|"play", fen, turn, lines: {}, ready: bool }
  let jobCounter = 0;
  let pendingSyncCallback = null;
  let currentLines = []; // sorted array of parsed MultiPV lines for current position
  let lastPositionBest = null; // { evalCp, bestSan, bestUci } before the user's move

  // ---------------- Stockfish UCI ----------------
  function initEngine() {
    try {
      sfWorker = new Worker("vendor/stockfish.js");
    } catch (err) {
      engineMeta.textContent = "Failed to start Stockfish Worker";
      return;
    }

    sfWorker.onmessage = (e) => handleEngineLine(String(e.data || "").trim());
    sfWorker.onerror = () => {
      engineMeta.textContent = "Stockfish worker error";
      statusDot.className = "status-dot";
    };

    sfWorker.postMessage("uci");
  }

  function sendUci(cmd) {
    if (sfWorker) sfWorker.postMessage(cmd);
  }

  function syncAndRun(callback) {
    pendingSyncCallback = callback;
    sendUci("stop");
    sendUci("isready");
  }

  function handleEngineLine(line) {
    if (!line) return;

    if (line === "uciok") {
      sendUci("setoption name Hash value 32");
      sendUci("isready");
      return;
    }

    if (line === "readyok") {
      if (!sfReady) {
        sfReady = true;
        statusDot.className = "status-dot ready";
        engineMeta.textContent = "Stockfish ready";
        onPositionChanged();
      } else if (pendingSyncCallback) {
        const cb = pendingSyncCallback;
        pendingSyncCallback = null;
        cb();
      }
      return;
    }

    if (!activeJob) return;

    if (line.startsWith("info ") && activeJob.type === "analyze") {
      parseInfoLine(line, activeJob);
    } else if (line.startsWith("bestmove ")) {
      const parts = line.split(/\s+/);
      const uciMove = parts[1];
      if (activeJob.type === "play") {
        const job = activeJob;
        activeJob = null;
        statusDot.className = "status-dot ready";
        if (uciMove && uciMove !== "(none)" && game.fen() === job.fen) {
          applyEngineMove(uciMove);
        }
      } else if (activeJob.type === "analyze") {
        statusDot.className = "status-dot ready";
        engineMeta.textContent = `Depth ${activeJob.maxDepth || "?"} · Stockfish`;
        renderSuggestions();
      }
    }
  }

  function parseInfoLine(line, job) {
    if (!line.includes(" pv ") || !line.includes(" score ")) return;

    const depthMatch = line.match(/\bdepth (\d+)/);
    const multipvMatch = line.match(/\bmultipv (\d+)/);
    const scoreCpMatch = line.match(/\bscore cp (-?\d+)/);
    const scoreMateMatch = line.match(/\bscore mate (-?\d+)/);
    const pvMatch = line.match(/\bpv (.+)$/);

    if (!pvMatch) return;
    const depth = depthMatch ? parseInt(depthMatch[1], 10) : 1;
    const multipv = multipvMatch ? parseInt(multipvMatch[1], 10) : 1;

    let cp = 0;
    let mate = null;
    if (scoreMateMatch) {
      mate = parseInt(scoreMateMatch[1], 10);
      cp = mate > 0 ? 10000 - mate * 10 : -10000 - mate * 10;
    } else if (scoreCpMatch) {
      cp = parseInt(scoreCpMatch[1], 10);
    }

    const uciMoves = pvMatch[1].trim().split(/\s+/);
    const sanLine = uciListToSan(job.fen, uciMoves.slice(0, 6));
    if (!sanLine.length) return;

    job.maxDepth = Math.max(job.maxDepth || 0, depth);
    job.lines[multipv] = {
      rank: multipv,
      depth,
      cp, // from side-to-move's perspective
      mate,
      uci: uciMoves[0],
      san: sanLine[0],
      pvSan: sanLine.join(" ")
    };

    currentLines = Object.values(job.lines).sort((a, b) => a.rank - b.rank);
    updateEvalBar(currentLines[0], job.turn);
    renderSuggestions();

    // Update coach feedback once we have a decent depth on the new position
    if (depth >= 8 && !job.feedbackDone && lastPositionBest && viewIndex === -1) {
      job.feedbackDone = true;
      evaluateLastHumanMove(currentLines[0], job.turn);
    }
  }

  function uciListToSan(fen, uciMoves) {
    const temp = new Chess(fen);
    const out = [];
    for (const uci of uciMoves) {
      const from = uci.slice(0, 2);
      const to = uci.slice(2, 4);
      const promotion = uci.length > 4 ? uci[4] : undefined;
      const m = temp.move({ from, to, promotion });
      if (!m) break;
      out.push(m.san);
    }
    return out;
  }

  function startAnalysis() {
    if (!sfReady) return;
    const displayedGame = getDisplayedGame();
    if (displayedGame.game_over()) {
      currentLines = [];
      renderSuggestions();
      drawArrows();
      return;
    }

    const shouldShowHints = mode === "coach" || hintsInPlayToggle.checked;
    const multiPv = shouldShowHints ? parseInt(multiPvSelect.value, 10) : 1;
    const depth = parseInt(depthSelect.value, 10);
    const fen = displayedGame.fen();
    const turn = displayedGame.turn();
    const myId = ++jobCounter;

    statusDot.className = "status-dot thinking";
    engineMeta.textContent = "Analyzing…";

    syncAndRun(() => {
      if (myId !== jobCounter) return;
      activeJob = { id: myId, type: "analyze", fen, turn, lines: {}, maxDepth: 0, feedbackDone: false };
      sendUci("setoption name Skill Level value 20");
      sendUci(`setoption name MultiPV value ${multiPv}`);
      sendUci(`position fen ${fen}`);
      sendUci(`go depth ${depth}`);
    });
  }

  function startEngineOpponentMove() {
    if (!sfReady || game.game_over()) return;
    const level = LEVELS[levelSelect.value] || LEVELS.intermediate;
    const fen = game.fen();
    const turn = game.turn();
    const myId = ++jobCounter;

    // For beginner/casual, occasionally make a human-like suboptimal move
    if (level.blunderRate > 0 && Math.random() < level.blunderRate) {
      const moves = game.moves({ verbose: true });
      if (moves.length > 1) {
        const pick = moves[Math.floor(Math.random() * moves.length)];
        setTimeout(() => {
          if (game.fen() === fen) {
            applyEngineMove(pick.from + pick.to + (pick.promotion || ""));
          }
        }, 320);
        return;
      }
    }

    statusDot.className = "status-dot thinking";
    engineMeta.textContent = `${level.label} thinking…`;

    syncAndRun(() => {
      if (myId !== jobCounter) return;
      activeJob = { id: myId, type: "play", fen, turn, lines: {} };
      sendUci("setoption name MultiPV value 1");
      sendUci(`setoption name Skill Level value ${level.skill}`);
      sendUci(`position fen ${fen}`);
      sendUci(`go depth ${level.depth} movetime ${level.movetime}`);
    });
  }

  function applyEngineMove(uciMove) {
    const from = uciMove.slice(0, 2);
    const to = uciMove.slice(2, 4);
    const promotion = uciMove.length > 4 ? uciMove[4] : undefined;
    const moveObj = game.move({ from, to, promotion });
    if (!moveObj) return;

    lastMove = { from: moveObj.from, to: moveObj.to };
    recordSnapshot(moveObj);
    onPositionChanged();
  }

  // ---------------- Evaluation & Coach Feedback ----------------
  function formatScore(cp, mate, turn) {
    // Convert to White's perspective for display
    const sign = turn === "w" ? 1 : -1;
    if (mate !== null && mate !== undefined) {
      const m = mate * sign;
      return (m > 0 ? "+" : "-") + "#" + Math.abs(m);
    }
    const val = (cp * sign) / 100;
    return (val >= 0 ? "+" : "") + val.toFixed(2);
  }

  function updateEvalBar(topLine, turn) {
    if (!topLine) return;
    const sign = turn === "w" ? 1 : -1;
    const whiteCp = topLine.cp * sign;

    evalScoreEl.textContent = formatScore(topLine.cp, topLine.mate, turn);

    // Sigmoid-like clamp for eval bar percentage (50% = 0.00)
    let pct;
    if (topLine.mate !== null && topLine.mate !== undefined) {
      pct = whiteCp > 0 ? 97 : 3;
    } else {
      pct = 50 + 50 * (2 / (1 + Math.exp(-0.0038 * whiteCp)) - 1);
      pct = Math.max(4, Math.min(96, pct));
    }
    evalFill.style.height = `${pct.toFixed(1)}%`;
  }

  function evaluateLastHumanMove(bestReplyLine, currentTurn) {
    if (!lastPositionBest || !bestReplyLine) return;
    const evalAfterFromHuman = currentTurn === lastPositionBest.humanTurn
      ? bestReplyLine.cp
      : -bestReplyLine.cp;
    const cpLoss = Math.max(0, lastPositionBest.cp - evalAfterFromHuman);
    const playedUci = lastMove ? lastMove.from + lastMove.to : "";
    const wasTopMove = lastPositionBest.bestUci && playedUci === lastPositionBest.bestUci.slice(0, 4);

    let label = "Good";
    let cls = "good";
    let msg = "";

    if (wasTopMove || cpLoss <= 15) {
      label = "Best Move";
      cls = "best";
      msg = `Strong choice! ${lastPositionBest.bestSan === getLastSan() ? lastPositionBest.bestSan : "Your move"} matches Stockfish's top recommendation.`;
    } else if (cpLoss <= 45) {
      label = "Good";
      cls = "good";
      msg = `Solid move (${(cpLoss / 100).toFixed(2)} pawn difference). Stockfish slightly preferred ${lastPositionBest.bestSan}.`;
    } else if (cpLoss <= 110) {
      label = "Inaccuracy";
      cls = "inaccuracy";
      msg = `Inaccuracy (−${(cpLoss / 100).toFixed(2)}). ${lastPositionBest.bestSan} was more accurate here.`;
    } else if (cpLoss <= 240) {
      label = "Mistake";
      cls = "mistake";
      msg = `Mistake (−${(cpLoss / 100).toFixed(2)}). Playing ${lastPositionBest.bestSan} would have kept a much better position.`;
    } else {
      label = "Blunder";
      cls = "blunder";
      msg = `Blunder! (−${(cpLoss / 100).toFixed(2)}). Missed ${lastPositionBest.bestSan}, giving away a big advantage.`;
    }

    moveQualityBadge.textContent = label;
    moveQualityBadge.className = `quality-badge ${cls}`;
    coachFeedbackText.textContent = msg;
  }

  function getLastSan() {
    if (!snapshots.length) return "";
    return snapshots[snapshots.length - 1].san;
  }

  // ---------------- Board Rendering & Interaction ----------------
  function getDisplayedGame() {
    if (viewIndex >= 0 && snapshots[viewIndex]) {
      return new Chess(snapshots[viewIndex].fen);
    }
    return game;
  }

  function renderBoard() {
    const g = getDisplayedGame();
    const board = g.board();
    boardEl.innerHTML = "";

    const files = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const ranks = ["8", "7", "6", "5", "4", "3", "2", "1"];

    // Find king in check
    let checkSquare = null;
    if (g.in_check()) {
      const turn = g.turn();
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
          const p = board[r][c];
          if (p && p.type === "k" && p.color === turn) {
            checkSquare = files[c] + ranks[r];
          }
        }
      }
    }

    const activeLastMove = viewIndex >= 0 && snapshots[viewIndex]
      ? { from: snapshots[viewIndex].from, to: snapshots[viewIndex].to }
      : lastMove;

    for (let vr = 0; vr < 8; vr++) {
      for (let vc = 0; vc < 8; vc++) {
        const r = flipped ? 7 - vr : vr;
        const c = flipped ? 7 - vc : vc;
        const sqName = files[c] + ranks[r];
        const isLight = (r + c) % 2 === 0;

        const sqEl = document.createElement("div");
        sqEl.className = `square ${isLight ? "light" : "dark"}`;
        sqEl.dataset.square = sqName;

        if (activeLastMove && (activeLastMove.from === sqName || activeLastMove.to === sqName)) {
          sqEl.classList.add("last-move");
        }
        if (selectedSquare === sqName) {
          sqEl.classList.add("selected");
        }
        if (checkSquare === sqName) {
          sqEl.classList.add("in-check");
        }

        const targetMove = legalTargets.find((m) => m.to === sqName);
        if (targetMove) {
          sqEl.classList.add(targetMove.captured ? "legal-capture" : "legal-dot");
        }

        // Coordinate labels on edges
        if (vc === 0) {
          const rk = document.createElement("span");
          rk.className = "coord-rank";
          rk.textContent = ranks[r];
          sqEl.appendChild(rk);
        }
        if (vr === 7) {
          const fl = document.createElement("span");
          fl.className = "coord-file";
          fl.textContent = files[c];
          sqEl.appendChild(fl);
        }

        const piece = board[r][c];
        if (piece) {
          const code = piece.color + piece.type.toUpperCase();
          const img = document.createElement("img");
          img.src = PIECE_IMAGES[code];
          img.alt = code;
          img.className = "piece";
          img.draggable = canInteractWithPiece(piece.color);
          img.addEventListener("dragstart", (e) => onDragStart(e, sqName));
          sqEl.appendChild(img);
        }

        sqEl.addEventListener("click", () => onSquareClick(sqName));
        sqEl.addEventListener("dragover", (e) => e.preventDefault());
        sqEl.addEventListener("drop", (e) => onDrop(e, sqName));

        boardEl.appendChild(sqEl);
      }
    }

    drawArrows();
    renderCapturedAndLabels(g);
  }

  function canInteractWithPiece(pieceColor) {
    if (viewIndex !== -1) return false;
    if (game.game_over()) return false;
    if (game.turn() !== pieceColor) return false;
    if (mode === "play" && game.turn() !== humanColor) return false;
    return true;
  }

  function onSquareClick(sqName) {
    if (viewIndex !== -1) {
      // Jump back to live position on click
      viewIndex = -1;
      onPositionChanged();
      return;
    }
    if (game.game_over()) return;
    if (mode === "play" && game.turn() !== humanColor) return;

    const targetMove = legalTargets.find((m) => m.to === sqName);
    if (selectedSquare && targetMove) {
      attemptMove(selectedSquare, sqName);
      return;
    }

    const piece = game.get(sqName);
    if (piece && piece.color === game.turn()) {
      selectedSquare = sqName;
      legalTargets = game.moves({ square: sqName, verbose: true });
    } else {
      selectedSquare = null;
      legalTargets = [];
    }
    renderBoard();
  }

  function onDragStart(e, sqName) {
    if (viewIndex !== -1 || game.game_over()) {
      e.preventDefault();
      return;
    }
    selectedSquare = sqName;
    legalTargets = game.moves({ square: sqName, verbose: true });
    e.dataTransfer.setData("text/plain", sqName);
    // Delay re-render slightly so drag ghost stays intact
    setTimeout(() => renderBoard(), 0);
  }

  function onDrop(e, targetSq) {
    e.preventDefault();
    const fromSq = e.dataTransfer.getData("text/plain") || selectedSquare;
    if (!fromSq || fromSq === targetSq) return;
    attemptMove(fromSq, targetSq);
  }

  function attemptMove(from, to) {
    const moves = game.moves({ square: from, verbose: true }).filter((m) => m.to === to);
    if (!moves.length) {
      selectedSquare = null;
      legalTargets = [];
      renderBoard();
      return;
    }

    // Check promotion
    if (moves.some((m) => m.promotion)) {
      pendingPromotion = { from, to };
      showPromotionModal(game.turn());
      return;
    }

    executeHumanMove(from, to);
  }

  function executeHumanMove(from, to, promotion) {
    // Save engine's best line for this position before we move, for coach feedback
    if (currentLines.length > 0) {
      lastPositionBest = {
        humanTurn: game.turn(),
        cp: currentLines[0].cp,
        bestSan: currentLines[0].san,
        bestUci: currentLines[0].uci
      };
    } else {
      lastPositionBest = null;
    }

    const moveObj = game.move({ from, to, promotion });
    selectedSquare = null;
    legalTargets = [];
    if (!moveObj) {
      renderBoard();
      return;
    }

    lastMove = { from: moveObj.from, to: moveObj.to };
    recordSnapshot(moveObj);
    onPositionChanged();
  }

  function showPromotionModal(color) {
    promoChoices.innerHTML = "";
    ["q", "r", "b", "n"].forEach((p) => {
      const btn = document.createElement("button");
      btn.className = "promo-btn";
      const img = document.createElement("img");
      img.src = PIECE_IMAGES[color + p.toUpperCase()];
      btn.appendChild(img);
      btn.addEventListener("click", () => {
        promoModal.classList.add("hidden");
        const { from, to } = pendingPromotion;
        pendingPromotion = null;
        executeHumanMove(from, to, p);
      });
      promoChoices.appendChild(btn);
    });
    promoModal.classList.remove("hidden");
  }

  function recordSnapshot(moveObj) {
    snapshots.push({
      fen: game.fen(),
      san: moveObj.san,
      from: moveObj.from,
      to: moveObj.to
    });
    viewIndex = -1;
  }

  // ---------------- Arrows & Suggestions ----------------
  function squareCenter(sq) {
    const files = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const c = files.indexOf(sq[0]);
    const r = 8 - parseInt(sq[1], 10);
    const vc = flipped ? 7 - c : c;
    const vr = flipped ? 7 - r : r;
    return { x: vc * 100 + 50, y: vr * 100 + 50 };
  }

  function drawArrows() {
    // Keep <defs>, clear lines
    const defs = arrowLayer.querySelector("defs");
    arrowLayer.innerHTML = "";
    if (defs) arrowLayer.appendChild(defs);

    const showArrows = arrowsToggle.checked && (mode === "coach" || hintsInPlayToggle.checked);
    if (!showArrows) return;

    const linesToDraw = hoveredArrow ? [hoveredArrow] : currentLines.slice(0, 3);
    const colors = [
      { stroke: "rgba(34, 197, 94, 0.85)", marker: "url(#arrow-green)" },
      { stroke: "rgba(59, 130, 246, 0.78)", marker: "url(#arrow-blue)" },
      { stroke: "rgba(245, 158, 11, 0.75)", marker: "url(#arrow-amber)" }
    ];

    linesToDraw.forEach((line, idx) => {
      if (!line || !line.uci) return;
      const from = line.uci.slice(0, 2);
      const to = line.uci.slice(2, 4);
      const p1 = squareCenter(from);
      const p2 = squareCenter(to);

      // Shorten arrow tip slightly so it lands cleanly in center
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const len = Math.hypot(dx, dy) || 1;
      const endX = p2.x - (dx / len) * 18;
      const endY = p2.y - (dy / len) * 18;

      const style = colors[hoveredArrow ? 0 : idx] || colors[2];
      const svgLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
      svgLine.setAttribute("x1", p1.x);
      svgLine.setAttribute("y1", p1.y);
      svgLine.setAttribute("x2", endX);
      svgLine.setAttribute("y2", endY);
      svgLine.setAttribute("stroke", style.stroke);
      svgLine.setAttribute("stroke-width", idx === 0 || hoveredArrow ? "14" : "10");
      svgLine.setAttribute("stroke-linecap", "round");
      svgLine.setAttribute("marker-end", style.marker);
      arrowLayer.appendChild(svgLine);
    });
  }

  function renderSuggestions() {
    const showHints = mode === "coach" || hintsInPlayToggle.checked;
    if (!showHints) {
      suggestionsList.innerHTML = `<div class="empty-state">Coach hints hidden during game. Toggle "Show Coach Hints" above to enable.</div>`;
      drawArrows();
      return;
    }

    const g = getDisplayedGame();
    if (g.game_over()) {
      suggestionsList.innerHTML = `<div class="empty-state">Game over — no further moves.</div>`;
      drawArrows();
      return;
    }

    if (!currentLines.length) {
      suggestionsList.innerHTML = `<div class="empty-state">Calculating best options…</div>`;
      drawArrows();
      return;
    }

    const turn = g.turn();
    suggestionsList.innerHTML = "";
    currentLines.forEach((line) => {
      const item = document.createElement("div");
      item.className = "suggestion-item";
      item.title = "Click to play this move";

      const rank = document.createElement("span");
      rank.className = `sugg-rank r${line.rank}`;
      rank.textContent = line.rank;

      const move = document.createElement("span");
      move.className = "sugg-move";
      move.textContent = line.san;

      const score = document.createElement("span");
      score.className = "sugg-score";
      score.textContent = formatScore(line.cp, line.mate, turn);

      const pv = document.createElement("span");
      pv.className = "sugg-pv";
      pv.textContent = line.pvSan;

      item.append(rank, move, score, pv);

      item.addEventListener("mouseenter", () => {
        hoveredArrow = line;
        drawArrows();
      });
      item.addEventListener("mouseleave", () => {
        hoveredArrow = null;
        drawArrows();
      });
      item.addEventListener("click", () => {
        if (viewIndex !== -1) return;
        if (mode === "play" && game.turn() !== humanColor) return;
        const from = line.uci.slice(0, 2);
        const to = line.uci.slice(2, 4);
        const promo = line.uci.length > 4 ? line.uci[4] : undefined;
        executeHumanMove(from, to, promo);
      });

      suggestionsList.appendChild(item);
    });

    drawArrows();
  }

  // ---------------- History, Captured, Status ----------------
  function renderMoveList() {
    moveListEl.innerHTML = "";
    for (let i = 0; i < snapshots.length; i += 2) {
      const numEl = document.createElement("div");
      numEl.className = "move-num";
      numEl.textContent = `${Math.floor(i / 2) + 1}.`;
      moveListEl.appendChild(numEl);

      [i, i + 1].forEach((idx) => {
        const cell = document.createElement("div");
        cell.className = "move-cell";
        if (snapshots[idx]) {
          cell.textContent = snapshots[idx].san;
          const isCurrent = viewIndex === -1 ? idx === snapshots.length - 1 : idx === viewIndex;
          if (isCurrent) cell.classList.add("current");
          cell.addEventListener("click", () => {
            viewIndex = idx === snapshots.length - 1 ? -1 : idx;
            selectedSquare = null;
            legalTargets = [];
            renderBoard();
            renderMoveList();
            startAnalysis();
          });
        }
        moveListEl.appendChild(cell);
      });
    }
    moveListEl.scrollTop = moveListEl.scrollHeight;
  }

  function renderCapturedAndLabels(g) {
    const startCounts = { w: { p: 8, n: 2, b: 2, r: 2, q: 1 }, b: { p: 8, n: 2, b: 2, r: 2, q: 1 } };
    const currCounts = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };
    const board = g.board();
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = board[r][c];
        if (p && p.type !== "k") currCounts[p.color][p.type]++;
      }
    }

    const whiteMat = Object.keys(currCounts.w).reduce((s, t) => s + currCounts.w[t] * PIECE_VALUES[t], 0);
    const blackMat = Object.keys(currCounts.b).reduce((s, t) => s + currCounts.b[t] * PIECE_VALUES[t], 0);

    const buildCaptured = (capturedColor, adv) => {
      const frag = document.createDocumentFragment();
      ["q", "r", "b", "n", "p"].forEach((t) => {
        const missing = Math.max(0, startCounts[capturedColor][t] - currCounts[capturedColor][t]);
        for (let k = 0; k < missing; k++) {
          const img = document.createElement("img");
          img.src = PIECE_IMAGES[capturedColor + t.toUpperCase()];
          img.className = "captured-piece";
          frag.appendChild(img);
        }
      });
      if (adv > 0) {
        const span = document.createElement("span");
        span.className = "material-adv";
        span.textContent = `+${adv}`;
        frag.appendChild(span);
      }
      return frag;
    };

    const topColor = flipped ? "w" : "b";
    const bottomColor = flipped ? "b" : "w";

    topCaptured.innerHTML = "";
    bottomCaptured.innerHTML = "";
    topCaptured.appendChild(buildCaptured(bottomColor, topColor === "w" ? whiteMat - blackMat : blackMat - whiteMat));
    bottomCaptured.appendChild(buildCaptured(topColor, bottomColor === "w" ? whiteMat - blackMat : blackMat - whiteMat));

    const labelFor = (color) => {
      if (mode === "coach") return color === "w" ? "White (Analysis)" : "Black (Analysis)";
      if (color === humanColor) return "You";
      return `Stockfish · ${LEVELS[levelSelect.value].label}`;
    };

    topPlayerBadge.textContent = topColor === "w" ? "White" : "Black";
    bottomPlayerBadge.textContent = bottomColor === "w" ? "White" : "Black";
    topPlayerName.textContent = labelFor(topColor);
    bottomPlayerName.textContent = labelFor(bottomColor);
  }

  function updateStatusText() {
    const g = getDisplayedGame();
    if (g.in_checkmate()) {
      const winner = g.turn() === "w" ? "Black" : "White";
      gameStatusText.textContent = `Checkmate! ${winner} wins.`;
    } else if (g.in_stalemate()) {
      gameStatusText.textContent = "Draw by stalemate.";
    } else if (g.in_threefold_repetition()) {
      gameStatusText.textContent = "Draw by repetition.";
    } else if (g.insufficient_material()) {
      gameStatusText.textContent = "Draw by insufficient material.";
    } else if (g.in_draw()) {
      gameStatusText.textContent = "Draw.";
    } else {
      const side = g.turn() === "w" ? "White" : "Black";
      gameStatusText.textContent = g.in_check() ? `${side} to move (Check!)` : `${side} to move`;
    }
  }

  function onPositionChanged() {
    currentLines = [];
    hoveredArrow = null;
    renderBoard();
    renderMoveList();
    updateStatusText();

    if (mode === "play" && viewIndex === -1 && !game.game_over() && game.turn() !== humanColor) {
      suggestionsList.innerHTML = `<div class="empty-state">Engine is thinking about its move…</div>`;
      startEngineOpponentMove();
    } else {
      startAnalysis();
    }
  }

  // ---------------- Controls & Events ----------------
  function setMode(newMode) {
    mode = newMode;
    modeCoachBtn.classList.toggle("active", mode === "coach");
    modePlayBtn.classList.toggle("active", mode === "play");
    playControls.classList.toggle("hidden", mode !== "play");
    coachControls.classList.toggle("hidden", mode !== "coach");
    levelLabel.textContent = mode === "coach" ? "Coach Mode" : LEVELS[levelSelect.value].label;

    if (mode === "play") {
      humanColor = sideSelect.value;
      flipped = humanColor === "b";
    }
    onPositionChanged();
  }

  function resetGame(fen) {
    game = fen ? new Chess(fen) : new Chess();
    snapshots = [];
    viewIndex = -1;
    selectedSquare = null;
    legalTargets = [];
    lastMove = null;
    lastPositionBest = null;
    moveQualityBadge.textContent = "Ready";
    moveQualityBadge.className = "quality-badge neutral";
    coachFeedbackText.textContent = "Make a move on the board to see top engine options, evaluation, and coaching feedback.";
    onPositionChanged();
  }

  modeCoachBtn.addEventListener("click", () => setMode("coach"));
  modePlayBtn.addEventListener("click", () => setMode("play"));

  sideSelect.addEventListener("change", () => {
    humanColor = sideSelect.value;
    flipped = humanColor === "b";
    resetGame();
  });

  levelSelect.addEventListener("change", () => {
    if (mode === "play") levelLabel.textContent = LEVELS[levelSelect.value].label;
    renderCapturedAndLabels(getDisplayedGame());
  });

  hintsInPlayToggle.addEventListener("change", () => onPositionChanged());
  multiPvSelect.addEventListener("change", () => startAnalysis());
  depthSelect.addEventListener("change", () => startAnalysis());
  arrowsToggle.addEventListener("change", () => drawArrows());

  newGameBtn.addEventListener("click", () => resetGame());

  undoBtn.addEventListener("click", () => {
    if (!snapshots.length) return;
    viewIndex = -1;
    // In Play mode, undo both engine's reply and human's move if it's human's turn
    if (mode === "play" && game.turn() === humanColor && snapshots.length >= 2) {
      game.undo();
      game.undo();
      snapshots.pop();
      snapshots.pop();
    } else {
      game.undo();
      snapshots.pop();
    }
    const prev = snapshots[snapshots.length - 1];
    lastMove = prev ? { from: prev.from, to: prev.to } : null;
    lastPositionBest = null;
    selectedSquare = null;
    legalTargets = [];
    onPositionChanged();
  });

  flipBtn.addEventListener("click", () => {
    flipped = !flipped;
    renderBoard();
  });

  copyFenBtn.addEventListener("click", async () => {
    const fen = getDisplayedGame().fen();
    try {
      await navigator.clipboard.writeText(fen);
      copyFenBtn.textContent = "Copied!";
      setTimeout(() => { copyFenBtn.textContent = "Copy FEN"; }, 1400);
    } catch {
      window.prompt("Copy FEN:", fen);
    }
  });

  loadFenBtn.addEventListener("click", () => {
    fenInput.value = getDisplayedGame().fen();
    fenError.classList.add("hidden");
    fenModal.classList.remove("hidden");
  });

  cancelFenBtn.addEventListener("click", () => fenModal.classList.add("hidden"));
  confirmFenBtn.addEventListener("click", () => {
    const val = fenInput.value.trim();
    const test = new Chess();
    if (!test.load(val)) {
      fenError.classList.remove("hidden");
      return;
    }
    fenModal.classList.add("hidden");
    resetGame(val);
  });

  // Boot
  renderBoard();
  updateStatusText();
  initEngine();
})();
