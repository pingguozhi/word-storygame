/* =========================================================
   交互短剧 · 背单词 —— 剧本引擎
   仅读取同目录 story.json 驱动全部玩法，运行时不生成任何剧情。
   玩法逻辑（严格按产品规则）：
   1. 场景：图片淡入 + 缓慢平移动效，字幕逐行弹出；
   2. 字幕播完后【点击屏幕】才出现剧情走向按钮；
   3. 点击选项后弹出该段生词释义，轻触任意处消失并翻页；
   4. 到达拼写节点：点击屏幕后出现输入框 + 提交按钮；
      拼对 → 完美结局；拼错 → 普通结局（不卡住）；
      支持 wrongNextIf 条件分支（由前面选项设置的 flag 决定走向）；
   5. 结局解锁记录保存在 localStorage；
   6. 剧情树为流程图：全部节点 + 连线，本次游玩走过的路径金色高亮，
      已解锁结局可点击回放（参考隐形守护者 / 底特律：变人）。
   ========================================================= */

(function () {
  'use strict';

  var STORY_FILES = ['story.json'];
  var SAVE_PREFIX = 'cnWordDrama_';
  var LINE_MS = 1500;
  var KENBURNS_MS = 16000;

  var $ = function (s) { return document.querySelector(s); };

  var story = null;
  var loadedStories = [];
  var pickerOpen = false;
  var sceneWords = [];
  var pendingNext = null;
  var pendingTapAction = null;
  var currentSpellNode = null;
  var currentLines = [];
  var subtitleInProgress = false;
  var onSubtitleDone = null;
  var timers = [];
  var spellLocked = false;
  var flags = {};
  var visitedNodes = [];
  var currentNodeId = null;

  function clearTimers() {
    timers.forEach(clearTimeout);
    timers = [];
  }

  /* ================= 数据加载 ================= */

  function fetchJSON(file) {
    return new Promise(function (resolve, reject) {
      fetch(file, { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(resolve)
        .catch(function () {
          var xhr = new XMLHttpRequest();
          xhr.open('GET', file, true);
          xhr.onload = function () {
            try { resolve(JSON.parse(xhr.responseText)); }
            catch (e) { reject(e); }
          };
          xhr.onerror = function () { reject(new Error('xhr failed')); };
          xhr.send();
        });
    });
  }

  function loadStories() {
    var list = [];
    return Promise.all(STORY_FILES.map(function (f) {
      return fetchJSON(f).then(function (d) { list.push(d); }, function () {});
    })).then(function () { return list; });
  }

  /* ================= 节点查找 ================= */

  function findNode(id) {
    if (!story) return null;
    var arr = story.scenes || [];
    for (var i = 0; i < arr.length; i++) if (arr[i].id === id) return { kind: 'scene', node: arr[i] };
    arr = story.spellNodes || [];
    for (i = 0; i < arr.length; i++) if (arr[i].id === id) return { kind: 'spell', node: arr[i] };
    arr = story.endings || [];
    for (i = 0; i < arr.length; i++) if (arr[i].id === id) return { kind: 'ending', node: arr[i] };
    return null;
  }

  /* ================= 场景图片：淡入 + 缓慢平移 ================= */

  function showMedia(src) {
    var el = $('#sceneMedia');
    el.classList.remove('kenburns', 'missing');
    el.removeAttribute('data-missing');
    el.style.backgroundImage = 'none';
    el.style.opacity = 0;
    void el.offsetWidth;
    var img = new Image();
    img.onload = function () {
      if (el.dataset.src !== src) {
        el.style.backgroundImage = 'url("' + src + '")';
        el.dataset.src = src;
        el.classList.add('kenburns');
        el.style.animationDuration = KENBURNS_MS + 'ms';
        requestAnimationFrame(function () { el.style.opacity = 1; });
      }
    };
    img.onerror = function () {
      // 图片缺失：显示待配图提示，不阻塞游玩
      el.dataset.src = src;
      el.setAttribute('data-missing', src);
      el.classList.add('missing');
      el.style.opacity = 1;
    };
    img.src = src;
  }

  /* ================= 字幕：逐行弹出，点击快进 ================= */

  function renderLineText(text) {
    // 【单词】高亮显示
    var el = document.createElement('p');
    el.className = 'line';
    var parts = String(text).split(/(【[^】]+】)/g);
    parts.forEach(function (part) {
      if (!part) return;
      var m = part.match(/^【(.+?)】$/);
      if (m) {
        var em = document.createElement('span');
        em.className = 'em-word';
        em.textContent = m[1];
        el.appendChild(em);
      } else {
        el.appendChild(document.createTextNode(part));
      }
    });
    return el;
  }

  function showSubtitle(lines, onDone) {
    var box = $('#subtitle');
    box.innerHTML = '';
    box.hidden = false;
    currentLines = lines || [];
    subtitleInProgress = true;
    onSubtitleDone = onDone;
    $('#stageTip').textContent = '点击画面可跳过字幕';
    if (!currentLines.length) { finishSubtitle(); return; }
    currentLines.forEach(function (line, i) {
      timers.push(setTimeout(function () {
        var p = renderLineText(line);
        box.appendChild(p);
      }, i * LINE_MS));
    });
    timers.push(setTimeout(finishSubtitle, currentLines.length * LINE_MS + 400));
  }

  function skipSubtitle() {
    if (!subtitleInProgress) return;
    clearTimers();
    var box = $('#subtitle');
    box.innerHTML = '';
    currentLines.forEach(function (line) {
      var p = renderLineText(line);
      p.classList.add('show');
      box.appendChild(p);
    });
    finishSubtitle();
  }

  function finishSubtitle() {
    subtitleInProgress = false;
    var fn = onSubtitleDone;
    onSubtitleDone = null;
    if (typeof fn === 'function') fn();
  }

  /* ================= 剧情走向选项 ================= */

  function showChoices(choices) {
    var box = $('#choices');
    box.innerHTML = '';
    box.hidden = false;
    (choices || []).forEach(function (c) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'choice-btn enter';
      btn.textContent = c.text;
      btn.addEventListener('click', function (e) { e.stopPropagation(); onChoice(c); });
      box.appendChild(btn);
    });
  }

  function onChoice(choice) {
    $('#choices').hidden = true;
    if (choice.setFlags) {
      Object.keys(choice.setFlags).forEach(function (k) { flags[k] = choice.setFlags[k]; });
    }
    if (sceneWords && sceneWords.length) {
      pendingNext = choice.next;
      showWordPopup(sceneWords);
    } else {
      goTo(choice.next);
    }
  }

  /* ================= 生词释义弹窗 ================= */

  function showWordPopup(words) {
    var list = $('#wordList');
    list.innerHTML = '';
    (words || []).forEach(function (w) {
      var item = document.createElement('div');
      item.className = 'word-item';
      var wp = document.createElement('p');
      wp.className = 'w-word';
      wp.textContent = w.word;
      item.appendChild(wp);
      var mp = document.createElement('p');
      mp.className = 'w-meaning';
      mp.textContent = w.meaning;
      item.appendChild(mp);
      if (w.tip) {
        var tp = document.createElement('p');
        tp.className = 'w-tip';
        tp.textContent = w.tip;
        item.appendChild(tp);
      }
      list.appendChild(item);
    });
    var popup = $('#wordPopup');
    popup.hidden = false;
    requestAnimationFrame(function () { requestAnimationFrame(function () { popup.classList.add('show'); }); });
  }

  /* ================= 拼写任务 ================= */

  function showSpellUI() {
    if (!currentSpellNode || !currentSpellNode.spell) return;
    $('#spellHint').textContent = currentSpellNode.spell.hint || '把单词拼写出来';
    $('#spell').hidden = false;
    setTimeout(function () { try { $('#spellInput').focus(); } catch (e) {} }, 120);
  }

  function spellWrongTarget(node) {
    var cond = node.wrongNextIf;
    if (cond && cond.flag && flags[cond.flag] === cond.value) {
      return cond.then || node.wrongNext;
    }
    if (cond) return cond.else || node.wrongNext;
    return node.wrongNext;
  }

  function submitSpell() {
    if (spellLocked || !currentSpellNode) return;
    spellLocked = true;
    var val = $('#spellInput').value.trim().toLowerCase();
    var target = String(currentSpellNode.spell.word || '').toLowerCase();
    var ok = !!target && val === target;
    var btn = $('#spellSubmit');
    var fb = $('#spellFeedback');
    btn.classList.add(ok ? 'ok' : 'no');
    fb.textContent = ok ? '拼对了，记忆 +1' : '记错了也没关系，遗憾也是故事的一部分';
    var nextId = ok ? currentSpellNode.correctNext : spellWrongTarget(currentSpellNode);
    setTimeout(function () {
      spellLocked = false;
      $('#spell').hidden = true;
      goTo(nextId);
    }, 1600);
  }

  /* ================= 结局 ================= */

  function showEndingPanel(node) {
    var tag = $('#endingTag');
    var perfect = node.type === 'perfect';
    tag.textContent = perfect ? '完美结局' : '普通结局';
    tag.className = 'ending-tag ' + (perfect ? 'perfect' : 'normal');
    $('#endingTitle').textContent = node.title || '结局';
    $('#endingDesc').textContent = perfect
      ? '你拼出了关键单词，解锁了更完整的真相。'
      : '留一点遗憾，也许是再玩一次的理由。';
    var panel = $('#endingPanel');
    panel.hidden = false;
    requestAnimationFrame(function () { requestAnimationFrame(function () { panel.classList.add('show'); }); });
  }

  function closeEndingPanel() {
    var p = $('#endingPanel');
    p.classList.remove('show');
    p.hidden = true;
  }

  /* ================= 结局解锁记录（localStorage） ================= */

  function saveKey() { return SAVE_PREFIX + story.game.id + '_endings'; }

  function getUnlocked() {
    try { return JSON.parse(localStorage.getItem(saveKey()) || '[]'); }
    catch (e) { return []; }
  }

  function isUnlocked(id) { return getUnlocked().indexOf(id) !== -1; }

  function markEnding(id) {
    var arr = getUnlocked();
    if (arr.indexOf(id) === -1) {
      arr.push(id);
      try { localStorage.setItem(saveKey(), JSON.stringify(arr)); } catch (e) {}
    }
  }

  /* ================= 选择故事 ================= */

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function getUnlockedFor(data) {
    var key = SAVE_PREFIX + data.game.id + '_endings';
    try { return JSON.parse(localStorage.getItem(key) || '[]'); }
    catch (e) { return []; }
  }

  function renderStoryPicker() {
    var box = $('#storyList');
    box.innerHTML = '';
    loadedStories.forEach(function (data) {
      if (!data || !data.game || !data.game.title) return;
      var cover = data.game.cover ||
        (data.scenes && data.scenes[0] && data.scenes[0].image) || '';
      var endings = (data.game.endings || []).length;
      var got = getUnlockedFor(data).length;
      var hot = endings > 0 && got === endings;
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'story-card';
      card.innerHTML =
        '<span class="story-cover" data-cover=""></span>' +
        '<span class="story-progress">' + got + '/' + endings + '</span>' +
        '<span class="story-card-body">' +
          '<span class="story-card-title">' + escapeHtml(data.game.title) + '</span>' +
          '<span class="story-card-sub">' + escapeHtml(data.game.subtitle || '') + '</span>' +
          '<span class="story-card-meta">' +
            '<span>' + (data.scenes || []).length + ' 幕剧情</span>' +
            '<span>' + (data.spellNodes || []).length + ' 处拼写</span>' +
            '<span class="meta-hot">' + endings + ' 个结局</span>' +
          '</span>' +
          (hot
            ? '<span class="story-card-play">&#10022; 全部结局已集齐</span>'
            : '<span class="story-card-play">点击开始 &#8594;</span>') +
        '</span>';
      card.addEventListener('click', function () { selectStory(data); });
      box.appendChild(card);
      if (cover) {
        var coverEl = card.querySelector('.story-cover');
        var probe = new Image();
        probe.onload = function () {
          coverEl.style.backgroundImage = 'url(\'' + cover + '\')';
          coverEl.setAttribute('data-cover', cover);
        };
        probe.onerror = function () { coverEl.classList.add('missing'); };
        probe.src = cover;
      } else {
        card.querySelector('.story-cover').classList.add('missing');
      }
    });
  }

  function showStoryPicker() {
    if (subtitleInProgress) skipSubtitle();
    clearTimers();
    pendingTapAction = null;
    closeEndingPanel();
    closeTree();
    renderStoryPicker();
    var picker = $('#storyPicker');
    picker.hidden = false;
    pickerOpen = true;
    document.body.classList.add('no-scroll');
  }

  function hideStoryPicker() {
    $('#storyPicker').hidden = true;
    pickerOpen = false;
    document.body.classList.remove('no-scroll');
  }

  function selectStory(data) {
    hideStoryPicker();
    story = data;
    document.title = story.game.title || '交互短剧 · 背单词';
    $('#gameTitle').textContent = story.game.title || '';
    $('#gameSubtitle').textContent = story.game.subtitle || '';
    flags = {};
    visitedNodes = [];
    currentNodeId = null;
    goTo(story.game.startSceneId);
  }

  /* ================= 剧情树（流程图） ================= */

  function buildTreeData() {
    var nodes = [];
    var map = {};
    var edges = [];

    function addNode(id) {
      if (!id || map[id]) return map[id] || null;
      var found = findNode(id);
      if (!found) return null;
      var n = { id: id, kind: found.kind, node: found.node, title: found.node.title || found.node.id };
      nodes.push(n);
      map[id] = n;
      return n;
    }

    function nextsOf(found) {
      var list = [];
      if (found.kind === 'scene') {
        (found.node.choices || []).forEach(function (c) { list.push(c.next); });
      } else if (found.kind === 'spell') {
        list.push(found.node.correctNext);
        if (found.node.wrongNextIf) {
          list.push(found.node.wrongNextIf.then, found.node.wrongNextIf.else);
        } else {
          list.push(found.node.wrongNext);
        }
      }
      return list;
    }

    // 收集全部可达节点与边（用队列遍历，防止成环时死循环）
    var queue = [story.game.startSceneId];
    addNode(story.game.startSceneId);
    while (queue.length) {
      var id = queue.shift();
      var found = findNode(id);
      if (!found || found.kind === 'ending') continue;
      nextsOf(found).forEach(function (nid) {
        if (!nid) return;
        var child = addNode(nid);
        if (child && !edges.some(function (e) { return e.from === id && e.to === nid; })) {
          edges.push({ from: id, to: nid });
        }
        queue.push(nid);
      });
    }

    // 层级 = 最晚可达深度（max parent level + 1），反复迭代直至稳定
    var level = {};
    level[story.game.startSceneId] = 0;
    var changed = true;
    while (changed) {
      changed = false;
      edges.forEach(function (e) {
        var l = (level[e.from] === undefined ? -1 : level[e.from]) + 1;
        if (level[e.to] === undefined || level[e.to] < l) { level[e.to] = l; changed = true; }
      });
    }

    return { nodes: nodes, edges: edges, level: level };
  }

  function buildTreeNode(n) {
    var el = document.createElement('div');
    var isEnding = n.kind === 'ending';
    var locked = isEnding && !isUnlocked(n.id);
    var visited = visitedNodes.indexOf(n.id) !== -1;
    var cls = 'tree-node';
    if (isEnding) cls += (n.node.type === 'perfect' ? ' perfect' : ' normal');
    else cls += ' step';
    if (locked) cls += ' locked';
    if (visited) cls += ' visited';
    if (n.id === currentNodeId) cls += ' current';
    el.className = cls;

    var tag = document.createElement('p');
    tag.className = 'node-tag';
    if (isEnding) tag.textContent = locked ? '未解锁' : (n.node.type === 'perfect' ? '完美结局' : '普通结局');
    else if (n.kind === 'spell') tag.textContent = '拼写';
    else if (n.node.words && n.node.words.length) tag.textContent = n.node.words[0].word;
    else tag.textContent = '剧情';

    var title = document.createElement('h3');
    title.className = 'node-title' + (locked ? ' lock' : '');
    title.textContent = locked ? '？？？' : n.title;
    el.appendChild(tag);
    el.appendChild(title);
    if (!locked && isEnding) el.addEventListener('click', function () { closeTree(); goTo(n.id); });
    return el;
  }

  /* ================= 本作全部单词（集齐结局后解锁） ================= */

  // 从剧本收集全部生词（场景词 + 拼写目标词），按单词去重并保留首次出现顺序
  function collectAllWords() {
    var seen = {};
    var words = [];
    function add(w) {
      if (!w || !w.word) return;
      var key = String(w.word).toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      words.push(w);
    }
    (story.scenes || []).forEach(function (s) {
      (s.words || []).forEach(add);
    });
    (story.spellNodes || []).forEach(function (s) {
      if (s.spell && s.spell.word) add({ word: s.spell.word, meaning: '', tip: '' });
    });
    return words;
  }

  function renderWordBook() {
    var list = $('#wordBookList');
    list.innerHTML = '';
    collectAllWords().forEach(function (w) {
      var item = document.createElement('div');
      item.className = 'word-item';
      var wp = document.createElement('p');
      wp.className = 'w-word';
      wp.textContent = w.word;
      item.appendChild(wp);
      var mp = document.createElement('p');
      mp.className = 'w-meaning';
      mp.textContent = w.meaning || '（拼写目标词）';
      item.appendChild(mp);
      if (w.tip) {
        var tp = document.createElement('p');
        tp.className = 'w-tip';
        tp.textContent = w.tip;
        item.appendChild(tp);
      }
      list.appendChild(item);
    });
  }

  function openWordBook() {
    renderWordBook();
    $('#wordBook').hidden = false;
    document.body.classList.add('no-scroll');
  }

  function closeWordBook() {
    $('#wordBook').hidden = true;
    if ($('#treeModal').hidden && $('#storyPicker').hidden) {
      document.body.classList.remove('no-scroll');
    }
  }

  function renderTree() {
    var canvas = $('#treeCanvas');
    canvas.innerHTML = '';
    var data = buildTreeData();
    var levels = {};
    data.nodes.forEach(function (n) {
      var l = data.level[n.id] === undefined ? 0 : data.level[n.id];
      (levels[l] = levels[l] || []).push(n);
    });
    var keys = Object.keys(levels).map(Number).sort(function (a, b) { return a - b; });

    var col = document.createElement('div');
    col.className = 'tree-col';
    var nodeEls = {};
    keys.forEach(function (lv) {
      var row = document.createElement('div');
      row.className = 'tree-row';
      levels[lv].forEach(function (n) {
        var el = buildTreeNode(n);
        row.appendChild(el);
        nodeEls[n.id] = el;
      });
      col.appendChild(row);
    });
    canvas.appendChild(col);

    var unlockedArr = getUnlocked();
    var all = (story.game.endings || []).length > 0 &&
      story.game.endings.every(function (e) { return unlockedArr.indexOf(e.id) !== -1; });
    $('#collectBanner').hidden = !all;

    // 剧情树常驻按钮：随时查看本作全部单词
    var btn = $('#wordArchiveBtn');
    btn.hidden = false;
    var total = collectAllWords().length;
    btn.innerHTML = '&#10022; 本作全部单词（' + total + ' 个） &#10022;';

    requestAnimationFrame(function () {
      drawTreeEdges(canvas, col, data.edges, nodeEls);
    });
  }

  function drawTreeEdges(canvas, col, edges, nodeEls) {
    var svgNS = 'http://www.w3.org/2000/svg';
    var cr = col.getBoundingClientRect();
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'tree-svg');
    svg.setAttribute('width', cr.width);
    svg.setAttribute('height', cr.height);
    svg.setAttribute('viewBox', '0 0 ' + cr.width + ' ' + cr.height);
    svg.setAttribute('preserveAspectRatio', 'none');
    edges.forEach(function (e) {
      var a = nodeEls[e.from], b = nodeEls[e.to];
      if (!a || !b) return;
      var ar = a.getBoundingClientRect(), br = b.getBoundingClientRect();
      var x1 = ar.left - cr.left + ar.width / 2;
      var y1 = ar.bottom - cr.top;
      var x2 = br.left - cr.left + br.width / 2;
      var y2 = br.top - cr.top;
      var vy = Math.max(16, (y2 - y1) * 0.55);
      var path = document.createElementNS(svgNS, 'path');
      path.setAttribute('d', 'M ' + x1 + ' ' + y1 +
        ' C ' + x1 + ' ' + (y1 + vy) + ', ' + x2 + ' ' + (y2 - vy) + ', ' + x2 + ' ' + y2);
      var visited = visitedNodes.indexOf(e.from) !== -1 && visitedNodes.indexOf(e.to) !== -1;
      path.setAttribute('class', 'tree-edge' + (visited ? ' visited' : ''));
      svg.appendChild(path);
    });
    canvas.appendChild(svg);
  }

  function openTree() {
    if (subtitleInProgress) skipSubtitle();
    renderTree();
    $('#treeModal').hidden = false;
    document.body.classList.add('no-scroll');
  }

  function closeTree() {
    $('#treeModal').hidden = true;
    document.body.classList.remove('no-scroll');
  }

  /* ================= 节点播放 ================= */

  function resetStage() {
    clearTimers();
    pendingTapAction = null;
    $('#choices').hidden = true;
    $('#choices').innerHTML = '';
    $('#spell').hidden = true;
    $('#subtitle').hidden = true;
    $('#subtitle').innerHTML = '';
    $('#spellInput').value = '';
    $('#spellFeedback').textContent = '';
    $('#spellSubmit').classList.remove('ok', 'no');
    $('#stageTip').style.opacity = '1';
    closeEndingPanel();
  }

  function goTo(id) {
    var found = findNode(id);
    if (!found) return;
    resetStage();
    currentNodeId = id;
    if (visitedNodes.indexOf(id) === -1) visitedNodes.push(id);
    var kind = found.kind;
    var node = found.node;
    if (kind === 'scene') {
      sceneWords = node.words || [];
      showMedia(node.image);
      showSubtitle(node.lines, function () {
        $('#stageTip').textContent = '轻触画面，做出选择';
        pendingTapAction = function () { showChoices(node.choices); };
      });
    } else if (kind === 'spell') {
      sceneWords = [];
      currentSpellNode = node;
      showMedia(node.image);
      showSubtitle(node.lines, function () {
        $('#stageTip').textContent = '轻触画面，开始拼写';
        pendingTapAction = function () { showSpellUI(); };
      });
    } else {
      sceneWords = [];
      markEnding(node.id);
      showMedia(node.image);
      showSubtitle(node.lines, function () {
        $('#stageTip').textContent = '轻触画面，查看结局';
        pendingTapAction = function () { showEndingPanel(node); };
      });
    }
  }

  /* ================= 事件绑定 ================= */

  function bindEvents() {
    // 点击画面：字幕快进 / 出选项 / 出拼写 / 出结局
    $('#stage').addEventListener('click', function (e) {
      if (e.target.closest('.choices') || e.target.closest('.spell')) return;
      if (subtitleInProgress) { skipSubtitle(); return; }
      if (pendingTapAction) {
        var fn = pendingTapAction;
        pendingTapAction = null;
        fn();
      }
    });

    // 释义弹窗：轻触任意处关闭并翻页
    $('#wordPopup').addEventListener('click', function () {
      var popup = $('#wordPopup');
      popup.classList.remove('show');
      popup.hidden = true;
      var next = pendingNext;
      pendingNext = null;
      if (next) goTo(next);
    });

    // 拼写提交
    $('#spellSubmit').addEventListener('click', submitSpell);
    $('#spellInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') submitSpell();
    });

    // 结局面板按钮
    $('#btnRestart').addEventListener('click', function () {
      closeEndingPanel();
      flags = {};
      visitedNodes = [];
      goTo(story.game.startSceneId);
    });
    $('#btnTree').addEventListener('click', function () { closeEndingPanel(); openTree(); });

    // 剧情树开关
    $('#treeBtn').addEventListener('click', openTree);
    $('#closeTree').addEventListener('click', closeTree);

    // 本作全部单词（集齐结局后解锁）
    $('#wordArchiveBtn').addEventListener('click', function (e) { e.stopPropagation(); openWordBook(); });
    $('#closeWordBook').addEventListener('click', closeWordBook);

    // 故事切换
    $('#storyBtn').addEventListener('click', showStoryPicker);
    $('#btnStories').addEventListener('click', function () { closeEndingPanel(); showStoryPicker(); });
  }

  function init() {
    bindEvents();
    loadStories()
      .then(function (list) {
        loadedStories = list.filter(function (d) {
          return d && d.game && d.game.startSceneId;
        });
        if (!loadedStories.length) { return; }
        $('#gameTitle').textContent = '交互短剧 · 背单词';
        $('#gameSubtitle').textContent = '选择一个故事开始';
        renderStoryPicker();
        $('#storyPicker').hidden = false;
        pickerOpen = true;
        document.body.classList.add('no-scroll');
      })
      .catch(function () {});
  }

  document.addEventListener('DOMContentLoaded', init);
})();
