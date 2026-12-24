/* AI 비서실 프론트엔드
 * - Google Sign-In(ID 토큰) → /api/auth/google → 24시간 세션 토큰(sessionStorage에만 저장)
 * - 401이면 즉시 세션을 비우고 로그인 화면으로 돌아갑니다.
 * - 탭1 비서실 지시: 1회 질문 · 25초 폴링 · 답을 띄우면 즉시 /ack
 * - 탭2 에이전트 채팅방: 28초 피드 동기화 · 말풍선 대화 · 정리는 화면에서만
 */
(function () {
  'use strict';

  var cfg = window.AI_OFFICE_CONFIG || {};
  var CONFIG_READY =
    Boolean(cfg.GOOGLE_CLIENT_ID && cfg.RELAY_BASE_URL) &&
    cfg.GOOGLE_CLIENT_ID.indexOf('YOUR_') !== 0 &&
    cfg.RELAY_BASE_URL.indexOf('YOUR-SERVICE') === -1;
  var DEMO_PARAM = new URLSearchParams(location.search).get('demo') === '1';

  var K = {
    session: 'aiOffice.session',
    email: 'aiOffice.email',
    mode: 'aiOffice.mode',
    turns: 'aiOffice.turns',
    tab: 'aiOffice.tab',
  };

  var POLL_ORDER_MS = 25000;   // 탭1: 25초
  var POLL_ROOM_MS = 28000;    // 탭2: 28초
  var USAGE_REFRESH_MS = 60000; // 사용량 패널: 1분
  var QUICK_FOLLOWUP_MS = 9000;
  var ARRANGE_KEEP = 4;        // '정리'는 화면에서 마지막 4개만 남깁니다

  var state = {
    demo: DEMO_PARAM,
    session: null,
    email: '',
    tab: 'order',
    target: 'muse',
    mode: 'meeting',
    turns: 4,
    order: new Map(),
    feed: new Map(),
    acked: new Set(),
    arranged: false,
    sending: false,
    orderTimer: null,
    roomTimer: null,
    quickTimer: null,
    lastSyncAt: 0,
    usage: null,
    usageAt: 0,
    usageLoading: false,
    config: null,          // /api/config 응답(참가자·업무 API 지원 여부)
    sheetOpen: false,
    // 신규 업무 시트 상태 — 1단계 3모드(single · pipeline · debate)
    task: {
      category: '',
      mode: 'single',
      assignee: 'agent-room',
      steps: ['agent-room', 'pickle', 'claude', 'gpt'],
      submitting: false,
    },
  };

  var $ = function (id) { return document.getElementById(id); };

  function baseUrl() {
    return String(cfg.RELAY_BASE_URL || '').replace(/\/+$/, '');
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  var toastTimer = null;
  function toast(message) {
    var node = document.querySelector('.toast');
    if (!node) {
      node = document.createElement('div');
      node.className = 'toast';
      node.setAttribute('role', 'status');
      document.body.appendChild(node);
    }
    node.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }, 2600);
  }

  function stripPrefix(text) {
    return String(text || '').replace(/^\s*\[자동\s*회의\s*\d+\s*\/\s*\d+\]\s*/, '').trim();
  }

  function topicOf(item) {
    if (item && item.topic) return item.topic;
    var body = stripPrefix(item && item.message);
    return body.split('\n')[0] || '회의';
  }

  function speakerOf(source) {
    if (source === 'system') return '알림';
    if (source === 'claude') return '클로드';
    if (source === 'gpt') return 'GPT';
    if (source === 'grok') return '그록';
    if (source === 'local') return '로컬';
    return source === 'pickle' ? '피클AI' : '메타 뮤즈';
  }

  function speakerClass(source) {
    if (source === 'system') return 'system';
    if (source === 'claude') return 'claude';
    if (source === 'gpt') return 'gpt';
    if (source === 'grok') return 'grok';
    if (source === 'local') return 'local';
    return source === 'pickle' ? 'pickle' : 'muse';
  }

  function speakerInitial(source) {
    if (source === 'system') return '!';
    if (source === 'claude') return '클';
    if (source === 'gpt') return 'G';
    if (source === 'grok') return '그';
    if (source === 'local') return '로';
    return source === 'pickle' ? '피' : '뮤';
  }

  // ------------------------------------------------------- 참가자 역할 줄
  // 누가 무슨 역할인지는 고정 문구, 누가 참가하는지는 서버 `/api/config`의
  // `debate_participants`가 정합니다(턴 번호는 표시하지 않습니다).
  // 구성이 4명이 아니게 바뀌어도 그 구성대로 줄이 다시 그려집니다.
  var ROLE_TEXT = {
    'agent-room': { full: '발제·구조화', mid: '발제', compact: '발제' },
    'pickle': { full: '자료조사·확인·실행', mid: '자료조사·실행', compact: '조사·실행' },
    'claude': { full: '검증·반박', mid: '검증', compact: '검증' },
    'gpt': { full: '비교·요약', mid: '요약', compact: '요약' },
    'grok': { full: '직설 반론·트렌드', mid: '반론·트렌드', compact: '반론' },
    'local': { full: '로컬 아이디어', mid: '아이디어', compact: '아이디어' },
  };
  // 데모(?demo=1)는 서버 없이 같은 구성으로 그립니다(현재 운영 구성과 같게).
  var DEMO_CONFIG = {
    debate_participants: ['agent-room', 'pickle', 'claude', 'local', 'grok', 'gpt'],
  };

  // '뮤즈' '피클'처럼 짧게 — 이름 규칙은 speakerOf 하나만 씁니다.
  function shortSpeakerOf(source) {
    return speakerOf(source).replace(/^메타\s+/, '').replace(/AI$/, '');
  }

  // 신규 업무 시트도 같은 역할 문구를 씁니다.
  var TASK_ROLES = ROLE_TEXT;

  function roleSpans(key) {
    var role = ROLE_TEXT[key];
    if (!role) return '';
    return ' <span class="role-text role-full">' + esc(role.full) + '</span>' +
      '<span class="role-text role-mid">' + esc(role.mid) + '</span>' +
      '<span class="role-text role-compact">' + esc(role.compact) + '</span>';
  }

  function participantsOf(config) {
    var parts = config && config.debate_participants;
    if (!Array.isArray(parts)) return [];
    var seen = {};
    return parts.filter(function (key) {
      if (typeof key !== 'string' || !key || seen[key]) return false;
      if (key === 'system' || key === 'web') return false;
      seen[key] = true;
      return true;
    });
  }

  function rolesHtml(parts) {
    return parts.map(function (key) {
      return '<span class="role">' +
        '<i class="role-dot ' + esc(speakerClass(key)) + '" aria-hidden="true"></i>' +
        '<span class="role-name">' + esc(shortSpeakerOf(key)) + '</span>' +
        // 역할 문구가 정의되지 않은 새 참가자는 이름만 보여 줍니다(역할을 지어내지 않음).
        roleSpans(key) +
        '</span>';
    }).join('');
  }

  function rolesPlain(parts) {
    return parts.map(function (key) {
      var role = ROLE_TEXT[key];
      return shortSpeakerOf(key) + (role ? ' ' + role.mid : '');
    }).join(' · ');
  }

  // 넘칠 때만 더 짧은 문구로 내려갑니다(가로 스크롤은 만들지 않음).
  // 6명처럼 참가자가 많은 구성에서는 문구를 다 빼고 이름만 남깁니다.
  // 항목이 flex로 줄어들면 scrollWidth가 실제 폭을 감추므로 잠시 줄어들지 않게 두고,
  // 내용 폭의 합과 안쪽 폭을 직접 비교합니다(scrollWidth는 가운데 정렬된 넘침을 반올림해 놓칩니다).
  function overflowsBox(box) {
    if (!box.clientWidth) return false; // 숨은 화면(다른 탭)에서는 재지 않습니다
    box.classList.add('is-measuring');
    var style = window.getComputedStyle(box);
    var inner = box.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    var gap = parseFloat(style.columnGap) || 0;
    var kids = box.children;
    var sum = 0;
    for (var i = 0; i < kids.length; i += 1) sum += kids[i].getBoundingClientRect().width;
    if (kids.length > 1) sum += gap * (kids.length - 1);
    box.classList.remove('is-measuring');
    return sum > inner + 0.5;
  }

  function fitRoles() {
    var bar = $('rolesBar');
    if (!bar || bar.hidden) return;
    bar.classList.remove('is-mid', 'is-tight', 'is-names');
    if (overflowsBox(bar)) bar.classList.add('is-mid');
    if (overflowsBox(bar)) bar.classList.add('is-tight');
    if (overflowsBox(bar)) bar.classList.add('is-names');
  }

  function setRoles(config) {
    var bar = $('rolesBar');
    if (!bar) return;
    var parts = participantsOf(config);
    if (!parts.length) {
      // 구성을 못 받으면 자리표시자 없이 조용히 숨깁니다.
      bar.hidden = true;
      bar.innerHTML = '';
      bar.removeAttribute('aria-label');
      return;
    }
    bar.innerHTML = rolesHtml(parts);
    bar.setAttribute('aria-label', '참가자 역할 — ' + rolesPlain(parts));
    bar.hidden = false;
    fitRoles();
  }

  function loadRoles() {
    if (state.demo) {
      setRoles(DEMO_CONFIG);
      return Promise.resolve();
    }
    return fetch(baseUrl() + '/api/config', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    })
      .then(function (res) { return res && res.ok ? res.json() : null; })
      .then(function (data) { state.config = data || null; setRoles(data); })
      .catch(function () { setRoles(null); });
  }

  // '회의 3/10'. 서버가 요약 턴(kind=summary)으로 표시한 항목에는 '· 요약'을 덧붙입니다.
  function turnLabel(item) {
    var label = '회의 ' + Number(item.turn_index || 1) + '/' + Number(item.max_turns || 1);
    return item.kind === 'summary' ? label + ' · 요약' : label;
  }

  // ------------------------------------------------------- 업무 배지 (1단계)
  // 항목에 mode/category가 있으면 말풍선 헤더에 작은 배지로 보여 줍니다.
  // 예: '마케팅 · 이어받기 2/4', '개발 · 한 명에게', '개발 · 함께 회의 3/13'
  var TASK_MODE_LABEL = { single: '한 명에게', pipeline: '이어받기', debate: '함께 회의' };

  function isTaskItem(item) {
    return Boolean(item && item.mode && TASK_MODE_LABEL[item.mode]);
  }

  function taskBadgeText(item) {
    if (!isTaskItem(item)) return '';
    var parts = [];
    if (item.category) parts.push(String(item.category));
    if (item.mode === 'pipeline') {
      parts.push('이어받기 ' + Number(item.step_index || item.turn_index || 1) + '/' +
        Number(item.step_count || item.max_turns || 1));
    } else if (item.mode === 'debate') {
      parts.push('함께 회의 ' + Number(item.turn_index || 1) + '/' + Number(item.max_turns || 1));
    } else {
      parts.push('한 명에게');
    }
    return parts.join(' · ');
  }

  function taskBadgeHtml(item) {
    var text = taskBadgeText(item);
    return text ? '<span class="task-badge">' + esc(text) + '</span>' : '';
  }

  function targetName(target) {
    return target === 'pickle' ? '피클AI' : '메타 뮤즈';
  }

  // ------------------------------------------------------- 시각·날짜(서울 고정)
  // 서버는 UTC ISO로 보내고, 화면은 기기 시간대와 상관없이 항상 Asia/Seoul로 표시합니다.
  // 한국은 1988년 이후 서머타임이 없어 UTC+9로 옮겨 UTC 게터를 읽으면 서울 벽시계가 됩니다
  // (Intl 시간대 지원이 없는 브라우저에서도 같은 결과).
  var SEOUL_OFFSET_MS = 9 * 60 * 60 * 1000;
  var WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  // ISO → 서울 기준 연/월/일/시/분/요일. 값이 없거나 깨졌으면 null(표시 생략).
  function seoulStamp(iso) {
    if (!iso) return null;
    var date = new Date(iso);
    if (isNaN(date.getTime())) return null;
    var s = new Date(date.getTime() + SEOUL_OFFSET_MS);
    var y = s.getUTCFullYear();
    var m = s.getUTCMonth() + 1;
    var d = s.getUTCDate();
    return {
      key: y + '-' + pad2(m) + '-' + pad2(d),
      y: y, m: m, d: d,
      h: s.getUTCHours(),
      mi: s.getUTCMinutes(),
      w: s.getUTCDay(),
    };
  }

  function dayOrdinal(stamp) {
    return Math.round(Date.UTC(stamp.y, stamp.m - 1, stamp.d) / 86400000);
  }

  // '오후 3:12'
  function clockText(stamp) {
    var mer = stamp.h < 12 ? '오전' : '오후';
    var hour = stamp.h % 12;
    if (!hour) hour = 12;
    return mer + ' ' + hour + ':' + pad2(stamp.mi);
  }

  function formatClock(iso) {
    var stamp = seoulStamp(iso);
    return stamp ? clockText(stamp) : '';
  }

  // '2026년 12월 15일 (화) 오후 3:12' — 마우스를 올렸을 때(title) 보여 주는 전체 표기
  function formatTime(iso) {
    var stamp = seoulStamp(iso);
    if (!stamp) return '';
    return stamp.y + '년 ' + stamp.m + '월 ' + stamp.d + '일 (' +
      WEEKDAYS[stamp.w] + ') ' + clockText(stamp);
  }

  // 날짜 구분선 문구: '오늘 · 12월 15일 (화)' / '어제 · 12월 14일 (월)' / '12월 13일 (일)'
  function dayLabel(stamp) {
    var today = seoulStamp(new Date().toISOString());
    var body = stamp.m + '월 ' + stamp.d + '일 (' + WEEKDAYS[stamp.w] + ')';
    if (today && stamp.y !== today.y) body = stamp.y + '년 ' + body;
    var diff = today ? dayOrdinal(today) - dayOrdinal(stamp) : -1;
    if (diff === 0) return '오늘 · ' + body;
    if (diff === 1) return '어제 · ' + body;
    return body;
  }

  function dayDividerHtml(stamp) {
    return '<div class="day-divider"><span>' + esc(dayLabel(stamp)) + '</span></div>';
  }

  // 말풍선 옆 작은 시각(없으면 아무것도 넣지 않습니다)
  function msgTimeHtml(iso) {
    var stamp = seoulStamp(iso);
    if (!stamp) return '';
    return '<span class="msg-time" title="' + esc(formatTime(iso)) + '">' +
      esc(clockText(stamp)) + '</span>';
  }

  function timeAgo(iso) {
    var date = new Date(iso || 0).getTime();
    if (!date) return '';
    var diff = Math.max(0, Math.round((Date.now() - date) / 1000));
    if (diff < 60) return '방금';
    if (diff < 3600) return Math.floor(diff / 60) + '분 전';
    if (diff < 86400) return Math.floor(diff / 3600) + '시간 전';
    return Math.floor(diff / 86400) + '일 전';
  }

  // ---------------------------------------------------------------- API

  function ApiError(message, status) {
    this.name = 'ApiError';
    this.message = message;
    this.status = status || 0;
  }
  ApiError.prototype = Object.create(Error.prototype);

  function api(path, options) {
    options = options || {};
    var method = options.method || 'GET';
    var useAuth = options.auth !== false;

    if (state.demo) {
      return Promise.reject(new ApiError('미리보기 모드에서는 서버로 보내지 않아요.', 0));
    }

    var headers = { Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (useAuth && state.session) headers.Authorization = 'Bearer ' + state.session;

    return fetch(baseUrl() + path, {
      method: method,
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store',
    })
      .catch(function () {
        throw new ApiError('릴레이에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.', 0);
      })
      .then(function (response) {
        if (response.status === 401 && useAuth) {
          signOut('세션이 만료됐어요. 다시 로그인해 주세요.');
          throw new ApiError('세션이 만료됐어요. 다시 로그인해 주세요.', 401);
        }
        if (response.status === 429) {
          var retry = response.headers.get('Retry-After');
          throw new ApiError(
            '요청이 잠깐 몰렸어요. ' + (retry ? retry + '초' : '잠시') + ' 뒤에 다시 시도해 주세요.',
            429
          );
        }
        return response.json().catch(function () { return null; }).then(function (data) {
          if (!response.ok) {
            var detail = data && (data.message || data.detail);
            if (typeof detail !== 'string') detail = '';
            throw new ApiError(detail || '요청을 처리하지 못했어요. (' + response.status + ')', response.status);
          }
          return data;
        });
      });
  }

  // ------------------------------------------------------------- 로그인

  function showGateError(message) {
    var node = $('gateError');
    node.textContent = message;
    node.hidden = false;
  }

  function hideGateError() {
    $('gateError').hidden = true;
  }

  function showGate(note) {
    $('appScreen').hidden = true;
    $('gateScreen').hidden = false;
    $('topbarRight').hidden = true;
    $('demoBanner').hidden = !state.demo;
    if (note) showGateError(note);
  }

  function enterApp() {
    $('gateScreen').hidden = true;
    $('appScreen').hidden = false;
    $('topbarRight').hidden = state.demo;
    $('userEmail').textContent = state.email || '로그인됨';
    $('demoBanner').hidden = !state.demo;
    hideGateError();
    applyMode();
    applyTarget();
    setTab(state.tab, true);
    loadRoles();
    if (state.demo) {
      seedDemo();
      renderOrder();
      renderFeed();
      renderUsage();
      updateOrderStatus();
      updateRoomStatus();
      return;
    }
    refreshOrder().catch(function () {});
    refreshFeed().catch(function () {});
    startPolling();
  }

  function signOut(message) {
    state.session = null;
    state.email = '';
    sessionStorage.removeItem(K.session);
    sessionStorage.removeItem(K.email);
    state.order.clear();
    state.feed.clear();
    state.acked.clear();
    state.usage = null;
    state.usageAt = 0;
    stopTimers();
    showGate(message || '');
  }

  function exchangeGoogleToken(idToken) {
    hideGateError();
    fetch(baseUrl() + '/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id_token: idToken }),
    })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (data) {
          if (response.status === 401) throw new ApiError('Google 토큰을 확인하지 못했어요. 다시 시도해 주세요.', 401);
          if (response.status === 403) {
            var detail = data && data.detail;
            if (detail === 'email_not_allowed') {
              throw new ApiError('허용된 계정이 아니에요. 주인 계정으로 로그인해 주세요.', 403);
            }
            throw new ApiError('지금은 로그인할 수 없어요. (설정 확인 필요)', 403);
          }
          if (response.status === 429) throw new ApiError('시도가 잠깐 몰렸어요. 1분 뒤 다시 시도해 주세요.', 429);
          if (!response.ok) throw new ApiError('로그인에 실패했어요. (' + response.status + ')', response.status);
          return data;
        });
      })
      .then(function (data) {
        state.session = data.session_token;
        state.email = data.email || '';
        sessionStorage.setItem(K.session, state.session);
        sessionStorage.setItem(K.email, state.email);
        enterApp();
      })
      .catch(function (error) {
        showGateError(error.message || '로그인에 실패했어요.');
      });
  }

  function initGoogleSignIn() {
    if (state.demo) return;
    if (!CONFIG_READY) {
      $('gateNote').hidden = false;
      $('gateNote').textContent =
        'config.js의 GOOGLE_CLIENT_ID와 RELAY_BASE_URL을 먼저 채워 주세요. ' +
        '아직이면 아래 버튼으로 화면만 미리 볼 수 있어요.';
      $('demoEnterBtn').hidden = false;
      return;
    }
    var script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = function () {
      try {
        window.google.accounts.id.initialize({
          client_id: cfg.GOOGLE_CLIENT_ID,
          callback: function (response) { exchangeGoogleToken(response.credential); },
          auto_select: false,
          cancel_on_tap_outside: true,
        });
        window.google.accounts.id.renderButton($('gsiButton'), {
          type: 'standard',
          theme: 'filled_black',
          size: 'large',
          shape: 'pill',
          text: 'signin_with',
          logo_alignment: 'left',
          locale: 'ko',
          width: 280,
        });
      } catch (err) {
        showGateError('Google 로그인을 초기화하지 못했어요. 새로고침해 주세요.');
      }
    };
    script.onerror = function () {
      showGateError('Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.');
    };
    document.head.appendChild(script);
  }

  function restoreSession() {
    var saved = sessionStorage.getItem(K.session);
    if (!saved) {
      showGate('');
      return;
    }
    state.session = saved;
    state.email = sessionStorage.getItem(K.email) || '';
    if (state.demo) {
      enterApp();
      return;
    }
    api('/api/muse-chat/replies?limit=1')
      .then(function () { enterApp(); })
      .catch(function (error) {
        if (error.status === 401) return; // api()가 이미 로그아웃 처리
        // 네트워크 오류 등은 화면은 열되 안내만
        enterApp();
        toast(error.message);
      });
  }

  // --------------------------------------------------------------- 탭/모드

  function setTab(tab, silent) {
    state.tab = tab === 'room' ? 'room' : 'order';
    sessionStorage.setItem(K.tab, state.tab);
    var isOrder = state.tab === 'order';
    $('tabOrder').classList.toggle('is-active', isOrder);
    $('tabRoom').classList.toggle('is-active', !isOrder);
    $('tabOrder').setAttribute('aria-selected', isOrder ? 'true' : 'false');
    $('tabRoom').setAttribute('aria-selected', isOrder ? 'false' : 'true');
    $('panelOrder').hidden = !isOrder;
    $('panelRoom').hidden = isOrder;
    if (!silent) startPolling();
    if (!silent && state.tab === 'order' && !state.demo) refreshOrder().catch(function () {});
    if (!silent && state.tab === 'room' && !state.demo) refreshFeed().catch(function () {});
    if (!isOrder && !state.demo) refreshUsage(false);
    if (!isOrder) scrollToBottom();
    // 숨은 동안에는 폭을 잴 수 없으니, 채팅방이 보일 때 칩·역할 줄을 다시 맞춥니다.
    if (!isOrder) { fitRoles(); fitChips(); }
    autoGrow($(isOrder ? 'orderInput' : 'roomInput'));
  }

  function applyMode() {
    var single = state.mode === 'single';
    $('modeSingle').classList.toggle('is-active', single);
    $('modeMeeting').classList.toggle('is-active', !single);
    $('modeSingle').setAttribute('aria-checked', single ? 'true' : 'false');
    $('modeMeeting').setAttribute('aria-checked', single ? 'false' : 'true');
    $('turnRow').hidden = single;
    $('modeHint').textContent = single
      ? '한 번 묻고 한 번 답해요. 대상은 ' + targetName(state.target) + '.'
      : '뮤즈·피클이 번갈아 회의해요. "주제:"로 시작하면 6명 토론. ' + state.turns + '턴에서 끝나요.';
    $('roomInput').placeholder = single
      ? '한 번만 물어볼 내용을 적어 주세요'
      : state.turns + "턴 회의로 이어갈 주제 ('주제:'면 6명 토론)";
    applyTurns();
  }

  function applyTurns() {
    var pills = $('turnPills').querySelectorAll('.pill');
    for (var i = 0; i < pills.length; i += 1) {
      var value = Number(pills[i].getAttribute('data-turns'));
      pills[i].classList.toggle('is-active', value === state.turns);
      pills[i].setAttribute('aria-pressed', value === state.turns ? 'true' : 'false');
    }
  }

  function applyTarget() {
    var chips = $('targetChips').querySelectorAll('.chip');
    for (var i = 0; i < chips.length; i += 1) {
      var active = chips[i].getAttribute('data-target') === state.target;
      chips[i].classList.toggle('is-active', active);
      chips[i].setAttribute('aria-checked', active ? 'true' : 'false');
    }
    $('targetHint').textContent = state.target === 'pickle'
      ? '한 번 묻고 한 번 답해요. 피클AI가 답합니다.'
      : '한 번 묻고 한 번 답해요. 메타 뮤즈가 답합니다.';
    if (state.mode === 'single') applyMode();
  }

  // ------------------------------------------------------------- 폴링

  function stopTimers() {
    clearInterval(state.orderTimer);
    clearInterval(state.roomTimer);
    clearTimeout(state.quickTimer);
    state.orderTimer = null;
    state.roomTimer = null;
    state.quickTimer = null;
  }

  function startPolling() {
    stopTimers();
    if (state.demo || !state.session) return;
    if (state.tab === 'order') {
      state.orderTimer = setInterval(function () {
        refreshOrder().catch(function () {});
      }, POLL_ORDER_MS);
    } else {
      state.roomTimer = setInterval(function () {
        refreshFeed().catch(function () {});
      }, POLL_ROOM_MS);
    }
  }

  function refreshOrder() {
    return api('/api/muse-chat/replies?limit=60').then(function (data) {
      var items = (data && data.items) || [];
      items.forEach(function (item) { state.order.set(item.id, item); });
      renderOrder();
      updateOrderStatus();
      var fresh = items.filter(function (item) {
        return item.reply && item.status === 'done' && !item.acked && !state.acked.has(item.id);
      });
      if (!fresh.length) return null;
      fresh.forEach(function (item) { state.acked.add(item.id); });
      return api('/api/muse-chat/ack', {
        method: 'POST',
        body: { ids: fresh.map(function (item) { return item.id; }) },
      })
        .then(function () {
          fresh.forEach(function (item) {
            var stored = state.order.get(item.id);
            if (stored) stored.acked = true;
          });
        })
        .catch(function () {
          // ack 실패는 다음 폴링에서 다시 시도됩니다.
          fresh.forEach(function (item) { state.acked.delete(item.id); });
        });
    });
  }

  function refreshFeed() {
    return api('/api/agent-chat/feed?limit=100').then(function (data) {
      var items = (data && data.items) || [];
      items.forEach(function (item) { state.feed.set(item.id, item); });
      state.lastSyncAt = Date.now();
      renderFeed();
      updateRoomStatus();
      refreshUsage(false);
    }).catch(function (error) {
      updateRoomStatus(error.message);
    });
  }

  // ------------------------------------------------------------- 탭1 렌더

  function renderOrder() {
    // 탭1은 기존 '지시 → 답' 카드만 보여 줍니다. 새 업무(모드 배지)는 채팅방에서 다룹니다.
    var items = Array.from(state.order.values())
      .filter(function (item) { return Number(item.max_turns || 1) <= 1 && !isTaskItem(item); })
      .sort(function (a, b) { return String(a.created_at).localeCompare(String(b.created_at)); })
      .reverse()
      .slice(0, 30);

    var thread = $('orderThread');
    if (!items.length) {
      thread.innerHTML = '<p class="empty">아직 보낸 지시가 없어요. 한 줄 적어 보내면 여기에 답이 쌓입니다.</p>';
      return;
    }

    thread.innerHTML = datedHtml(items, function (item) {
      var who = speakerOf(item.source);
      var cls = speakerClass(item.source);
      var reply = item.reply
        ? '<div class="card-a">' + esc(item.reply) + '</div>'
        : '<div class="card-wait">답변을 기다리는 중…</div>';
      var meta = ['<span class="tag ' + cls + '">' + esc(who) + '</span>'];
      var stamp = seoulStamp(item.created_at);
      if (stamp) {
        meta.push('<span class="card-time" title="' + esc(formatTime(item.created_at)) + '">' + esc(clockText(stamp)) + '</span>');
      }
      if (item.acked) meta.push('<span>확인함</span>');
      return (
        '<article class="card" data-id="' + esc(item.id) + '">' +
          '<div class="card-meta">' + meta.join('<span aria-hidden="true">·</span>') + '</div>' +
          '<div class="card-q">' + esc(topicOf(item)) + '</div>' +
          reply +
        '</article>'
      );
    });
  }

  function updateOrderStatus(message) {
    if (message) { $('orderStatus').textContent = message; return; }
    var waiting = Array.from(state.order.values()).filter(function (item) {
      return item.status === 'pending' && Number(item.max_turns || 1) <= 1 && !isTaskItem(item);
    });
    if (waiting.length) {
      $('orderStatus').textContent = '답변을 기다려요 · ' + waiting.length + '건 (25초마다 확인)';
    } else {
      var done = Array.from(state.order.values())
        .filter(function (item) { return item.reply && Number(item.max_turns || 1) <= 1 && !isTaskItem(item); })
        .sort(function (a, b) {
          return String(a.replied_at || a.created_at).localeCompare(String(b.replied_at || b.created_at));
        });
      $('orderStatus').textContent = done.length
        ? '마지막 답변 ' + timeAgo(done[done.length - 1].replied_at || done[done.length - 1].created_at)
        : '대기 중';
    }
  }

  // ------------------------------------------------------------- 탭2 렌더

  function bubbleHtml(item) {
    var isMeeting = Number(item.max_turns || 1) >= 2;
    var turn = Number(item.turn_index || 1);
    var sentTime = msgTimeHtml(item.created_at);
    var badge = taskBadgeHtml(item);
    var parts = [];

    if (isMeeting && turn >= 2) {
      // 2턴 이후 중계문 — 업무 모드면 '이어받기 n/m' / '함께 회의 n/m'으로 보여 줍니다.
      var relay = item.mode === 'pipeline'
        ? '🔗 이어받기 ' + turn + '/' + esc(item.max_turns)
        : item.mode === 'debate'
          ? '🤝 함께 회의 ' + turn + '/' + esc(item.max_turns)
          : '🤝 회의 ' + turn + '/' + esc(item.max_turns);
      if (item.category) relay = esc(item.category) + ' · ' + relay;
      parts.push(
        '<div class="relay-row">' +
          '<div class="relay-badge">' + relay +
          ' · ' + esc(speakerOf(item.source)) + '에게 전달 중</div>' +
          sentTime +
        '</div>'
      );
    } else {
      // '나' 말풍선: 시각은 말풍선 바깥 왼쪽(카카오톡처럼)
      parts.push(
        '<div class="msg me">' +
          sentTime +
          '<div class="bubble-wrap">' +
            '<div class="msg-head">' +
              '<span class="speaker">나</span>' +
              (badge || (isMeeting ? '<span class="turn-badge">' + esc(turnLabel(item)) + '</span>' : '')) +
            '</div>' +
            '<div class="bubble me">' + esc(topicOf(item)) + '</div>' +
          '</div>' +
          '<div class="avatar me" aria-hidden="true">나</div>' +
        '</div>'
      );
    }

    var cls = speakerClass(item.source);
    var who = speakerOf(item.source);
    // 답변 말풍선의 시각은 답변이 온 시각(replied_at), 없으면 보냈을 때를 씁니다.
    var answerTime = msgTimeHtml(item.replied_at || item.created_at);
    var head =
      '<div class="msg-head">' +
        '<span class="speaker">' + esc(who) + '</span>' +
        (badge || (isMeeting ? '<span class="turn-badge">' + esc(turnLabel(item)) + '</span>' : '')) +
        answerTime +
      '</div>';
    if (item.reply) {
      parts.push(
        '<div class="msg">' +
          '<div class="avatar ' + cls + '" aria-hidden="true">' + speakerInitial(item.source) + '</div>' +
          '<div class="bubble-wrap">' +
            head +
            '<div class="bubble ' + cls + '">' + esc(item.reply) + '</div>' +
          '</div>' +
        '</div>'
      );
    } else if (item.status === 'pending') {
      parts.push(
        '<div class="msg">' +
          '<div class="avatar ' + cls + '" aria-hidden="true">' + speakerInitial(item.source) + '</div>' +
          '<div class="bubble-wrap">' +
            head +
            '<div class="bubble ' + cls + ' wait">답변을 기다리는 중…</div>' +
          '</div>' +
        '</div>'
      );
    } else if (item.status === 'error') {
      // 내장 워커가 답을 올리지 못한 업무 단계
      var errorText = String(item.error || '답변을 올리지 못했어요.').replace(/^⚠️\s*/, '');
      parts.push(
        '<div class="msg">' +
          '<div class="avatar ' + cls + '" aria-hidden="true">' + speakerInitial(item.source) + '</div>' +
          '<div class="bubble-wrap">' +
            head +
            '<div class="bubble ' + cls + ' error">⚠️ ' + esc(errorText) + '</div>' +
          '</div>' +
        '</div>'
      );
    }
    return parts.join('');
  }

  // 날짜가 바뀌는 지점에 가운데 구분선을 넣습니다(시각이 없는 항목은 구분선 없이 그대로).
  function datedHtml(items, itemHtml) {
    var html = '';
    var lastKey = '';
    items.forEach(function (item) {
      var stamp = seoulStamp(item.created_at);
      if (stamp && stamp.key !== lastKey) {
        html += dayDividerHtml(stamp);
        lastKey = stamp.key;
      }
      html += itemHtml(item);
    });
    return html;
  }

  function renderFeed() {
    var items = Array.from(state.feed.values())
      .sort(function (a, b) { return String(a.created_at).localeCompare(String(b.created_at)); });
    var feed = $('roomFeed');
    if (!items.length) {
      feed.innerHTML = '<p class="empty">아직 대화가 없어요. 위의 ＋ 신규 업무로 시작하거나 아래에서 질문해 보세요.</p>';
      return;
    }
    var hidden = 0;
    if (state.arranged && items.length > ARRANGE_KEEP) {
      hidden = items.length - ARRANGE_KEEP;
      items = items.slice(-ARRANGE_KEEP);
    }
    var html = hidden
      ? '<div class="arranged-note">🧹 화면에서 ' + hidden + '개를 접었어요 · 서버 기록은 그대로</div>'
      : '';
    html += datedHtml(items, bubbleHtml);
    feed.innerHTML = html;
    scrollToBottom();
  }

  function scrollToBottom() {
    var scroll = $('roomScroll');
    if (!scroll || $('panelRoom').hidden) return;
    scroll.scrollTop = scroll.scrollHeight;
  }

  function updateRoomStatus(errorMessage) {
    if (errorMessage) { $('roomStatus').textContent = errorMessage; return; }
    var pending = Array.from(state.feed.values())
      .filter(function (item) { return item.status === 'pending'; })
      .sort(function (a, b) { return String(a.created_at).localeCompare(String(b.created_at)); });
    if (pending.length) {
      var last = pending[pending.length - 1];
      var meeting = Number(last.max_turns || 1) >= 2;
      var where = meeting ? ' · 회의 ' + Number(last.turn_index || 1) + '/' + last.max_turns : '';
      if (last.mode === 'pipeline') {
        where = ' · 이어받기 ' + Number(last.step_index || last.turn_index || 1) + '/' + last.max_turns;
      } else if (last.mode === 'debate') {
        where = ' · 함께 회의 ' + Number(last.turn_index || 1) + '/' + last.max_turns;
      }
      $('roomStatus').textContent =
        '다음 답변을 기다려요' + where + ' · ' + speakerOf(last.source);
    } else if (state.lastSyncAt) {
      $('roomStatus').textContent = '마지막 동기화 ' + timeAgo(new Date(state.lastSyncAt).toISOString());
    } else {
      $('roomStatus').textContent = '대기 중';
    }
  }

  // ------------------------------------------------------------- 사용량 패널

  function fmtNum(value) {
    return Number(value || 0).toLocaleString('ko-KR');
  }

  function fmtUsd(value) {
    var n = Number(value);
    return '$' + (n < 1 ? n.toFixed(4) : n.toFixed(2));
  }

  function fmtKrw(value) {
    return '₩' + Number(value).toLocaleString('ko-KR');
  }

  // 토큰 축약: 980 · 9.8k · 118k · 1.2M
  function fmtTok(value) {
    var n = Number(value || 0);
    if (!n) return '0';
    if (n < 1000) return String(n);
    if (n < 1000000) {
      var k = n / 1000;
      if (k >= 999.5) return '1M'; // 999,600처럼 반올림해 1000k가 되는 값
      return (k < 10 ? String(Math.round(k * 10) / 10) : String(Math.round(k))) + 'k';
    }
    var m = n / 1000000;
    return (m < 10 ? String(Math.round(m * 10) / 10) : String(Math.round(m))) + 'M';
  }

  // 칩 줄 참가자 순서와 짧은 이름(메타 뮤즈 → 피클 → 클로드 → 로컬 → 그록 → GPT)
  var CHIP_ORDER = [
    { key: 'agent-room', name: '뮤즈' },
    { key: 'pickle', name: '피클' },
    { key: 'claude', name: '클로드' },
    { key: 'local', name: '로컬' },
    { key: 'grok', name: '그록' },
    { key: 'gpt', name: 'GPT' },
  ];

  // 접힌 위젯에서도 보이는 참가자별 토큰 칩(이번 달). 값이 없으면 '미집계'.
  function chipsHtml(period) {
    var list = (period && period.participants) || [];
    var seen = {};
    var chips = CHIP_ORDER.map(function (slot) {
      var entry = null;
      list.forEach(function (p) { if (p && p.participant === slot.key && !seen[p.participant]) { entry = p; seen[p.participant] = true; } });
      return { name: slot.name, entry: entry };
    });
    // 서버가 보낸 다른 참가자도 뒤에 붙여 정보를 숨기지 않습니다.
    list.forEach(function (p) {
      if (p && p.participant && !seen[p.participant]) {
        seen[p.participant] = true;
        chips.push({ name: p.label || p.participant, entry: p });
      }
    });

    var reported = 0;
    var html = chips.map(function (chip) {
      var entry = chip.entry;
      var tokens = '';
      if (entry && entry.calls) {
        var total = (entry.total_tokens !== null && entry.total_tokens !== undefined)
          ? Number(entry.total_tokens)
          : Number(entry.input_tokens || 0) + Number(entry.output_tokens || 0);
        tokens = fmtTok(total);
        reported += 1;
      }
      // 값이 없는 칩은 좁은 화면에서 '미집계' 글자를 숨기고 이름만 남깁니다(아래 fitChips).
      var empty = tokens ? '' : ' is-empty';
      return '<span class="usage-chip' + empty + '">' + esc(chip.name) +
        ' <span class="chip-val">' + esc(tokens || '미집계') + '</span></span>';
    }).join('');

    // 집계된 참가자가 하나도 없으면(로딩·401·집계 전) 칩 줄 자체를 숨깁니다.
    return reported ? html : '';
  }

  // 칩이 줄 밖으로 나가면(참가자가 많은 구성·좁은 화면) 값 없는 칩의 '미집계' 글자를 접습니다.
  function fitChips() {
    var box = $('usageChips');
    if (!box || box.hidden) return;
    box.classList.remove('is-compact', 'hide-empty');
    if (overflowsBox(box)) box.classList.add('is-compact');
    if (overflowsBox(box)) box.classList.add('hide-empty');
  }

  function setUsageChips(html) {
    var box = $('usageChips');
    if (!box) return;
    if (!html) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.innerHTML = html;
    box.hidden = false;
    fitChips();
  }

  // '예상 $0.0123 · ₩17' / 보고 없음 '미집계' / 단가 없음 '단가 없음'
  function costText(entry) {
    if (!entry || !entry.calls) return '<span class="muted">미집계</span>';
    if (entry.cost_usd === null || entry.cost_usd === undefined) {
      return '<span class="muted">단가 없음</span>';
    }
    var text = '예상 ' + esc(fmtUsd(entry.cost_usd));
    if (entry.cost_krw !== null && entry.cost_krw !== undefined) text += ' · ' + esc(fmtKrw(entry.cost_krw));
    if (entry.unpriced_calls) text += ' <span class="muted">(단가 없는 ' + esc(entry.unpriced_calls) + '회 제외)</span>';
    return text;
  }

  function usageRow(entry, label, isTotal) {
    var tokens = entry && entry.calls
      ? '입력 ' + fmtNum(entry.input_tokens) + ' · 출력 ' + fmtNum(entry.output_tokens)
      : '';
    return '<div class="usage-row' + (isTotal ? ' is-total' : '') + '">' +
      '<span class="usage-name">' + esc(label) + '</span>' +
      '<span class="usage-tokens">' + esc(tokens || '토큰 보고 없음') + '</span>' +
      '<span class="usage-cost">' + costText(entry) + '</span>' +
    '</div>';
  }

  function periodHtml(title, period) {
    var rows = (period.participants || []).map(function (p) { return usageRow(p, p.label, false); });
    rows.push(usageRow(period.total, '합계', true));
    return '<section class="usage-sec"><h4>' + esc(title) + '</h4>' + rows.join('') + '</section>';
  }

  function budgetHtml(data) {
    var b = data.budget || {};
    if (!b.monthly_budget_usd) return '';
    var ratio = Math.max(0, Math.min(1, Number(b.ratio) || 0));
    var level = b.blocked ? 'danger' : (ratio >= 0.8 ? 'warn' : '');
    var limit = fmtUsd(b.monthly_budget_usd) +
      (b.monthly_budget_krw !== null && b.monthly_budget_krw !== undefined ? ' (' + fmtKrw(b.monthly_budget_krw) + ')' : '');
    var used = fmtUsd(b.used_usd) +
      (b.used_krw !== null && b.used_krw !== undefined ? ' (' + fmtKrw(b.used_krw) + ')' : '');
    var html = '<section class="usage-sec"><h4>월 예산</h4>' +
      '<div class="usage-bar ' + level + '" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' +
        Math.round(ratio * 100) + '"><i style="width:' + Math.round(ratio * 100) + '%"></i></div>' +
      '<div>예상 비용 ' + esc(used) + ' / 예산 ' + esc(limit) + ' · ' + Math.round((Number(b.ratio) || 0) * 100) + '%</div>';
    if (b.blocked) {
      html += '<p class="usage-alert">예산을 넘어 새 토론(주제:)과 자동 회의를 시작하지 않아요. 단일 질문과 진행 중인 토론은 계속돼요.</p>';
    }
    if (!b.enforceable) {
      html += '<p class="usage-warn">서버에 모델 단가가 설정되지 않아 예산 상한이 동작하지 않아요.</p>';
    }
    return html + '</section>';
  }

  function meetingsHtml(data) {
    var list = data.meetings || [];
    var avg = data.avg_meeting_cost_usd;
    var head = '<h4>토론 1회당 예상 비용</h4>';
    if (!list.length) {
      return '<section class="usage-sec">' + head + '<p class="usage-foot">이번 달 집계된 토론이 아직 없어요.</p></section>';
    }
    var avgText = (avg === null || avg === undefined)
      ? '평균 계산 불가(단가 없음)'
      : '평균 ' + fmtUsd(avg) + (data.avg_meeting_cost_krw !== null && data.avg_meeting_cost_krw !== undefined
          ? ' · ' + fmtKrw(data.avg_meeting_cost_krw) : '') + ' (이번 달 ' + fmtNum(data.meeting_count_month) + '회)';
    var rows = list.map(function (m) {
      var cost = (m.cost_usd === null || m.cost_usd === undefined) ? '단가 없음' : fmtUsd(m.cost_usd) +
        (m.cost_krw !== null && m.cost_krw !== undefined ? ' · ' + fmtKrw(m.cost_krw) : '');
      return '<div class="usage-meeting"><span class="topic">' + esc(m.topic || '(주제 없음)') +
        '</span><span class="cost">' + esc(cost) + '</span></div>';
    });
    return '<section class="usage-sec">' + head + '<p class="usage-foot">' + esc(avgText) + '</p>' + rows.join('') + '</section>';
  }

  function setUsageBar(ratio, blocked) {
    var mini = $('usageMini');
    var fill = $('usageMiniFill');
    if (!mini || !fill) return;
    var pct = Math.max(0, Math.min(100, Math.round((Number(ratio) || 0) * 100)));
    fill.style.width = pct + '%';
    mini.classList.toggle('warn', !blocked && pct >= 80);
    mini.classList.toggle('danger', Boolean(blocked));
  }

  function renderUsage() {
    var amount = $('usageAmount');
    var body = $('usageBody');
    if (!amount || !body) return;
    var data = state.usage;

    if (!data) {
      // 로그인 전·네트워크 실패·집계 전: 위젯은 그대로 두고 자리표시자만 보여 줍니다.
      amount.classList.add('is-placeholder');
      amount.textContent = state.usageLoading ? '불러오는 중…' : '사용량을 불러오지 못했어요';
      setUsageBar(0, false);
      setUsageChips('');
      body.innerHTML = '<p class="empty">' + (state.usageLoading
        ? '사용량을 불러오는 중이에요.'
        : '지금은 사용량을 볼 수 없어요. 잠시 뒤 이 줄을 눌러 다시 확인해 주세요.') + '</p>';
      return;
    }

    var month = data.month && data.month.total;
    var budget = data.budget || {};
    setUsageBar(budget.ratio, budget.blocked);

    amount.classList.remove('is-placeholder');
    if (!month || !month.calls) {
      amount.textContent = '집계된 사용량 없음';
      amount.classList.add('is-placeholder');
    } else if (month.cost_usd === null || month.cost_usd === undefined) {
      amount.textContent = fmtNum(month.total_tokens) + ' 토큰 · 단가 미설정';
    } else {
      amount.textContent = fmtUsd(month.cost_usd) +
        (month.cost_krw !== null && month.cost_krw !== undefined ? ' · ' + fmtKrw(month.cost_krw) : '');
    }
    body.innerHTML =
      budgetHtml(data) +
      periodHtml('이번 달 (' + (data.timezone || 'KST') + ')', data.month || {}) +
      periodHtml('오늘', data.today || {}) +
      meetingsHtml(data) +
      '<p class="usage-foot">' + esc(data.note || '') + ' 예상 비용은 서버에 설정된 모델 단가로 계산한 값이라 실제 청구액과 다를 수 있어요.</p>';

    setUsageChips(chipsHtml(data.month));
  }

  function refreshUsage(force) {
    if (state.demo || !state.session) return Promise.resolve();
    if (state.usageLoading) return Promise.resolve();
    if (!force && Date.now() - state.usageAt < USAGE_REFRESH_MS) return Promise.resolve();
    state.usageLoading = true;
    return api('/api/usage')
      .then(function (data) {
        state.usage = data;
        state.usageAt = Date.now();
      })
      .catch(function () { /* 패널만 실패해도 채팅은 계속 동작합니다 */ })
      .then(function () {
        state.usageLoading = false;
        renderUsage();
      });
  }

  // ------------------------------------------------------------- 보내기

  function sendOrder() {
    var message = $('orderInput').value.trim();
    if (!message) { toast('보낼 내용을 적어 주세요.'); return; }
    if (state.demo) { toast('미리보기 모드에서는 전송할 수 없어요.'); return; }
    if (state.sending) return;
    state.sending = true;
    $('orderSend').disabled = true;
    updateOrderStatus('보내는 중…');

    api('/api/muse-chat/send', {
      method: 'POST',
      body: { message: message, target: state.target, meeting_turns: 1 },
    })
      .then(function (data) {
        state.order.set(data.item.id, data.item);
        $('orderInput').value = '';
        autoGrow($('orderInput'));
        renderOrder();
        updateOrderStatus();
        if (data.blocked) {
          toast('월 예산을 넘어 새 토론을 시작하지 않았어요.');
          return;
        }
        toast(targetName(state.target) + '에게 보냈어요. 답은 25초마다 확인해요.');
      })
      .catch(function (error) {
        updateOrderStatus(error.message);
        toast(error.message);
      })
      .then(function () {
        state.sending = false;
        $('orderSend').disabled = false;
      });
  }

  function sendRoom() {
    var message = $('roomInput').value.trim();
    if (!message) { toast('보낼 내용을 적어 주세요.'); return; }
    if (state.demo) { toast('미리보기 모드에서는 전송할 수 없어요.'); return; }
    if (state.sending) return;

    var body = { message: message };
    if (state.mode === 'meeting') {
      body.meeting_turns = state.turns;
    } else {
      body.target = state.target;
      body.meeting_turns = 1;
    }

    state.sending = true;
    $('roomSend').disabled = true;
    $('roomStatus').textContent = '보내는 중…';

    api('/api/muse-chat/send', { method: 'POST', body: body })
      .then(function (data) {
        state.feed.set(data.item.id, data.item);
        $('roomInput').value = '';
        autoGrow($('roomInput'));
        renderFeed();
        updateRoomStatus();
        if (data.blocked) {
          toast('월 예산을 넘어 새 토론을 시작하지 않았어요.');
          refreshUsage(true);
          return;
        }
        toast(
          state.mode === 'meeting'
            ? state.turns + '턴 회의를 시작했어요. 뮤즈가 먼저 답합니다.'
            : targetName(state.target) + '에게 보냈어요.'
        );
        clearTimeout(state.quickTimer);
        state.quickTimer = setTimeout(function () {
          refreshFeed().catch(function () {});
        }, QUICK_FOLLOWUP_MS);
      })
      .catch(function (error) {
        updateRoomStatus(error.message);
        toast(error.message);
      })
      .then(function () {
        state.sending = false;
        $('roomSend').disabled = false;
      });
  }

  // ------------------------------------------------------------- 신규 업무 (1단계)
  // 카테고리 · 업무 내용 · 3모드(한 명에게 / 나눠서 이어받기 / 함께 회의) → POST /api/tasks

  function taskParticipants() {
    var parts = participantsOf(state.config || DEMO_CONFIG);
    if (parts.length) return parts;
    return ['agent-room', 'pickle', 'claude', 'gpt', 'grok', 'local'];
  }

  function taskTurnCount() {
    var cfg = state.config || DEMO_CONFIG;
    var turns = Number(cfg && cfg.debate_turns);
    return turns > 0 ? turns : 13;
  }

  function showTaskError(message) {
    var node = $('taskError');
    if (!node) return;
    node.textContent = message || '';
    node.hidden = !message;
  }

  function taskAssigneeHtml() {
    return taskParticipants().map(function (key) {
      var active = key === state.task.assignee;
      var role = TASK_ROLES[key] ? TASK_ROLES[key].compact : '';
      return '<button type="button" class="chip' + (active ? ' is-active' : '') + '" data-assignee="' + esc(key) +
        '" role="radio" aria-checked="' + (active ? 'true' : 'false') + '">' +
        esc(shortSpeakerOf(key)) + (role ? ' <span class="chip-sub">' + esc(role) + '</span>' : '') + '</button>';
    }).join('');
  }

  function taskStepsPickHtml() {
    var steps = state.task.steps;
    return taskParticipants().map(function (key) {
      var pos = steps.indexOf(key);
      var active = pos !== -1;
      return '<button type="button" class="chip step-chip' + (active ? ' is-active' : '') + '" data-step="' + esc(key) +
        '" aria-pressed="' + (active ? 'true' : 'false') + '">' +
        (active ? '<span class="step-pos">' + (pos + 1) + '</span>' : '') +
        esc(shortSpeakerOf(key)) + '</button>';
    }).join('');
  }

  function taskStepListHtml() {
    var steps = state.task.steps;
    if (!steps.length) return '<li class="step-empty">아직 고른 AI가 없어요. 위에서 순서대로 고르세요.</li>';
    return steps.map(function (key, index) {
      var role = TASK_ROLES[key] ? TASK_ROLES[key].compact : '';
      var name = shortSpeakerOf(key);
      return '<li class="step-item" data-key="' + esc(key) + '">' +
        '<span class="step-num">' + (index + 1) + '</span>' +
        '<span class="step-name">' + esc(name) + '</span>' +
        (role ? '<span class="step-role">' + esc(role) + '</span>' : '') +
        '<span class="step-ctrl">' +
          '<button type="button" class="step-btn" data-move="-1" data-index="' + index + '" aria-label="' + esc(name) + ' 앞으로"' + (index === 0 ? ' disabled' : '') + '>↑</button>' +
          '<button type="button" class="step-btn" data-move="1" data-index="' + index + '" aria-label="' + esc(name) + ' 뒤로"' + (index === steps.length - 1 ? ' disabled' : '') + '>↓</button>' +
          '<button type="button" class="step-btn step-remove" data-remove="' + index + '" aria-label="' + esc(name) + ' 빼기">✕</button>' +
        '</span>' +
      '</li>';
    }).join('');
  }

  function renderTaskSheet() {
    var task = state.task;
    var cats = $('taskCategories').querySelectorAll('.chip');
    for (var i = 0; i < cats.length; i += 1) {
      var active = cats[i].getAttribute('data-category') === task.category;
      cats[i].classList.toggle('is-active', active);
      cats[i].setAttribute('aria-checked', active ? 'true' : 'false');
    }
    var cards = $('taskModes').querySelectorAll('.mode-card');
    for (var j = 0; j < cards.length; j += 1) {
      var on = cards[j].getAttribute('data-mode') === task.mode;
      cards[j].classList.toggle('is-active', on);
      cards[j].setAttribute('aria-checked', on ? 'true' : 'false');
    }
    $('taskSinglePanel').hidden = task.mode !== 'single';
    $('taskPipelinePanel').hidden = task.mode !== 'pipeline';
    $('taskDebatePanel').hidden = task.mode !== 'debate';

    $('taskAssignee').innerHTML = taskAssigneeHtml();
    var assignee = task.assignee;
    var aRole = TASK_ROLES[assignee] ? TASK_ROLES[assignee].mid : '';
    $('taskAssigneeHint').textContent = assignee
      ? '담당: ' + shortSpeakerOf(assignee) + (aRole ? ' (' + aRole + ')' : '') + ' — 바로 답해요.'
      : '담당 AI를 골라 주세요.';

    $('taskStepsPick').innerHTML = taskStepsPickHtml();
    $('taskStepList').innerHTML = taskStepListHtml();
    var steps = task.steps;
    $('taskPipelineHint').textContent = steps.length >= 2
      ? steps.length + '단계 · 다음 단계가 이전 결과를 이어받아요.'
      : 'AI를 2명 이상 고르면 단계가 만들어져요. (2~6명)';

    var parts = taskParticipants();
    $('taskDebateDesc').textContent = parts.length + '명이 ' + taskTurnCount() + '턴으로 토론하고 요약해요';
    $('taskDebateHint').textContent =
      '참가자 ' + parts.length + '명이 ' + taskTurnCount() + '턴으로 토론하고, 마지막 참가자가 전체를 요약해요. ' +
      '카테고리와 내용만 있으면 바로 시작돼요.';
  }

  function openTaskSheet() {
    if (state.sheetOpen) return;
    // 참가자 구성이 바뀌어 기본 선택이 목록에 없으면 있는 참가자로 맞춥니다.
    var parts = taskParticipants();
    if (parts.length) {
      if (parts.indexOf(state.task.assignee) === -1) state.task.assignee = parts[0];
      state.task.steps = state.task.steps.filter(function (key) { return parts.indexOf(key) !== -1; });
    }
    state.sheetOpen = true;
    showTaskError('');
    $('taskBackdrop').hidden = false;
    $('taskSheet').hidden = false;
    renderTaskSheet();
    setTimeout(function () {
      var input = $('taskPrompt');
      if (input && !state.demo) input.focus();
    }, 30);
  }

  function closeTaskSheet() {
    if (!state.sheetOpen) return;
    state.sheetOpen = false;
    $('taskBackdrop').hidden = true;
    $('taskSheet').hidden = true;
    $('newTaskBtn').focus();
  }

  function setTaskMode(mode) {
    if (!TASK_MODE_LABEL[mode]) return;
    state.task.mode = mode;
    showTaskError('');
    renderTaskSheet();
  }

  function toggleTaskStep(key) {
    var steps = state.task.steps;
    var pos = steps.indexOf(key);
    if (pos === -1) steps.push(key);
    else steps.splice(pos, 1);
    showTaskError('');
    renderTaskSheet();
  }

  function moveTaskStep(index, delta) {
    var steps = state.task.steps;
    var next = index + delta;
    if (index < 0 || index >= steps.length || next < 0 || next >= steps.length) return;
    var tmp = steps[index];
    steps[index] = steps[next];
    steps[next] = tmp;
    showTaskError('');
    renderTaskSheet();
  }

  function resetTaskPrompt() {
    state.task.category = '';
    $('taskPrompt').value = '';
    autoGrow($('taskPrompt'));
  }

  function taskToast(data) {
    var task = data && data.task;
    if (!task) return '업무를 시작했어요.';
    if (task.mode === 'pipeline') {
      return '업무를 시작했어요. ' + task.total_turns + '단계 이어받기를 시작했어요.';
    }
    if (task.mode === 'debate') {
      return '업무를 시작했어요. 함께 회의 ' + task.total_turns + '턴을 시작했어요.';
    }
    return '업무를 시작했어요. ' + speakerOf(task.assignee) + '에게 보냈어요.';
  }

  function submitTask() {
    var prompt = $('taskPrompt').value.trim();
    var task = state.task;
    if (!prompt) { showTaskError('업무 내용을 적어 주세요.'); return; }
    if (task.mode === 'single' && !task.assignee) { showTaskError('담당 AI를 골라 주세요.'); return; }
    if (task.mode === 'pipeline' && task.steps.length < 2) {
      showTaskError('순서에 AI를 2명 이상 넣어 주세요.');
      return;
    }
    if (state.demo) { toast('미리보기 모드에서는 전송할 수 없어요.'); return; }
    if (task.submitting) return;

    var body = { prompt: prompt, mode: task.mode };
    if (task.category) body.category = task.category;
    if (task.mode === 'single') body.assignee = task.assignee;
    if (task.mode === 'pipeline') body.steps = task.steps.slice();

    task.submitting = true;
    showTaskError('');
    $('taskSubmit').disabled = true;
    $('taskSubmit').textContent = '시작하는 중…';

    api('/api/tasks', { method: 'POST', body: body })
      .then(function (data) {
        if (data.item) state.feed.set(data.item.id, data.item);
        resetTaskPrompt();
        closeTaskSheet();
        if (state.tab !== 'room') setTab('room');
        renderFeed();
        updateRoomStatus();
        if (data.blocked) {
          toast('월 예산을 넘어 새 업무를 시작하지 않았어요.');
          refreshUsage(true);
          return;
        }
        toast(taskToast(data));
        clearTimeout(state.quickTimer);
        state.quickTimer = setTimeout(function () {
          refreshFeed().catch(function () {});
        }, QUICK_FOLLOWUP_MS);
      })
      .catch(function (error) {
        // 릴레이가 아직 구버전(새 업무 API 없음)이면 기존 경로로 대신 보냅니다.
        if (error && (error.status === 404 || error.status === 405 || error.status === 501)) {
          fallbackTaskSend(body);
          return;
        }
        showTaskError(error && error.message ? error.message : '업무를 시작하지 못했어요.');
      })
      .then(function () {
        task.submitting = false;
        $('taskSubmit').disabled = false;
        $('taskSubmit').textContent = '업무 시작';
      });
  }

  // 구버전 릴레이 대비 — debate는 "주제:" 회의로, single은 뮤즈·피클 지시로 대신 보냅니다.
  function fallbackTaskSend(body) {
    var finish = function (data, message) {
      if (data.item) state.feed.set(data.item.id, data.item);
      resetTaskPrompt();
      closeTaskSheet();
      if (state.tab !== 'room') setTab('room');
      renderFeed();
      updateRoomStatus();
      toast(message);
    };
    var fail = function (err) { showTaskError(err && err.message ? err.message : '보내지 못했어요.'); };

    if (body.mode === 'debate') {
      var message = /^\s*주제\s*[:：]/.test(body.prompt) ? body.prompt : '주제: ' + body.prompt;
      api('/api/muse-chat/send', { method: 'POST', body: { message: message } })
        .then(function (data) { finish(data, '릴레이가 아직 새 버전이 아니라 회의로 대신 시작했어요.'); })
        .catch(fail);
      return;
    }
    if (body.mode === 'single' && (body.assignee === 'agent-room' || body.assignee === 'pickle')) {
      api('/api/muse-chat/send', {
        method: 'POST',
        body: { message: body.prompt, target: body.assignee === 'pickle' ? 'pickle' : 'muse', meeting_turns: 1 },
      })
        .then(function (data) { finish(data, '릴레이가 아직 새 버전이 아니라 기존 지시로 대신 보냈어요.'); })
        .catch(fail);
      return;
    }
    if (body.mode === 'single') {
      showTaskError('릴레이가 아직 새 업무 API를 지원하지 않아요. 지금은 뮤즈·피클에게만 보낼 수 있어요.');
      return;
    }
    showTaskError('릴레이가 아직 새 업무 API를 지원하지 않아 이어받기는 아직 안 돼요. 새 버전이 배포되면 쓸 수 있어요.');
  }

  // ------------------------------------------------------------- 데모

  function demoItem(overrides) {
    var base = {
      id: 'demo-' + Math.random().toString(16).slice(2, 10),
      message: '',
      source: 'agent-room',
      status: 'pending',
      reply: null,
      created_at: new Date().toISOString(),
      replied_at: null,
      acked: false,
      meeting_id: 'demo-meeting',
      topic: '12월 25일 대구 여행 점검',
      turn_index: 1,
      max_turns: 4,
      turns_left: 0,
    };
    Object.keys(overrides || {}).forEach(function (key) { base[key] = overrides[key]; });
    if (!base.replied_at && base.reply) base.replied_at = base.created_at;
    return base;
  }

  function demoUsage() {
    var p = function (key, label, inp, out, cost, calls) {
      return {
        participant: key, label: label, input_tokens: inp, output_tokens: out, total_tokens: inp + out,
        calls: calls, unpriced_calls: 0, reported: calls > 0,
        cost_usd: calls ? cost : 0, cost_krw: calls ? Math.round(cost * 1400) : 0,
      };
    };
    return {
      ok: true, timezone: 'Asia/Seoul', cost_label: '예상 비용', usd_krw_rate: 1400, prices_configured: true,
      note: '뮤즈·피클은 토큰 수를 보내지 않아 미집계입니다. 보고하는 워커(클로드·그록 등)만 집계됩니다.',
      today: { participants: [p('agent-room', '메타 뮤즈', 0, 0, 0, 0), p('pickle', '피클AI', 0, 0, 0, 0),
                 p('claude', '클로드', 9800, 2100, 0.061, 3), p('grok', '그록', 2600, 600, 0.0047, 2)],
               total: p('total', '합계', 12400, 2700, 0.0657, 5) },
      month: { participants: [p('agent-room', '메타 뮤즈', 0, 0, 0, 0), p('pickle', '피클AI', 0, 0, 0, 0),
                 p('claude', '클로드', 118400, 25300, 0.7347, 41), p('grok', '그록', 21400, 4800, 0.0388, 9)],
               total: p('total', '합계', 139800, 30100, 0.7735, 50) },
      meetings: [
        { meeting_id: 'm2', topic: '12월 25일 대구 여행 점검', started_at: new Date().toISOString(), calls: 4, input_tokens: 9800, output_tokens: 2100, cost_usd: 0.061, cost_krw: 85 },
        { meeting_id: 'm1', topic: '연말 이벤트 어떻게 할까', started_at: new Date().toISOString(), calls: 4, input_tokens: 11800, output_tokens: 2500, cost_usd: 0.0729, cost_krw: 102 },
      ],
      meeting_count_month: 9, avg_meeting_cost_usd: 0.0816, avg_meeting_cost_krw: 114,
      budget: { monthly_budget_usd: 1, monthly_budget_krw: 1400, used_usd: 0.7735, used_krw: 1083, remaining_usd: 0.2265,
                ratio: 0.7735, blocked: false, unpriced_calls: 0, enforceable: true },
    };
  }

  function seedDemo() {
    var now = Date.now();
    var at = function (minutesAgo) { return new Date(now - minutesAgo * 60000).toISOString(); };
    var topic = '12월 25일 대구 여행 점검';

    state.usage = demoUsage();
    state.feed.clear();
    // 여러 날짜에 걸친 대화 — 날짜 구분선(오늘·어제·그 이전)을 보여 주는 예시
    state.feed.set('d0b', demoItem({
      id: 'd0b', message: '지점 온라인 정보 점검 결과', topic: '지점 온라인 정보 점검 결과',
      source: 'pickle', status: 'done', turn_index: 1, max_turns: 1, turns_left: 0,
      created_at: at(60 * 48), reply: '27개 페이지 중 3건이 달라졌어요. 목록은 보고서에 정리했습니다.',
      replied_at: at(60 * 48 - 2),
    }));
    state.feed.set('d0a', demoItem({
      id: 'd0a', message: '어제 브리핑에 넣은 두 가지', topic: '어제 브리핑에 넣은 두 가지',
      source: 'agent-room', status: 'done', turn_index: 1, max_turns: 1, turns_left: 0,
      created_at: at(60 * 21), reply: '연말정산 미리보기와 건강검진 예약을 넣어 두었습니다.',
      replied_at: at(60 * 21 - 2),
    }));
    state.feed.set('d1', demoItem({
      id: 'd1', message: '[자동 회의 1/4] ' + topic, topic: topic,
      source: 'agent-room', status: 'done', turn_index: 1, max_turns: 4, turns_left: 3,
      created_at: at(8), reply: '숙소와 열차를 나눠 보겠습니다. 25일 오전 열차면 12시 전 도착이 가능해요.',
      replied_at: at(7),
    }));
    state.feed.set('d2', demoItem({
      id: 'd2', message: '[자동 회의 2/4] ' + topic, topic: topic,
      source: 'pickle', status: 'done', turn_index: 2, max_turns: 4, turns_left: 2,
      created_at: at(6), reply: '반려견 동반 숙소 3곳을 추렸어요. 엑스코까지 20분 이내입니다.',
      replied_at: at(5),
    }));
    state.feed.set('d3', demoItem({
      id: 'd3', message: '[자동 회의 3/4] ' + topic, topic: topic,
      source: 'agent-room', status: 'done', turn_index: 3, max_turns: 4, turns_left: 1,
      created_at: at(4), reply: '예약은 아직 잡지 않았습니다. 결제 전에 한 번 더 확인해 주세요.',
      replied_at: at(3),
    }));
    state.feed.set('d4', demoItem({
      id: 'd4', message: '[자동 회의 4/4] ' + topic, topic: topic,
      source: 'pickle', status: 'pending', turn_index: 4, max_turns: 4, turns_left: 0,
      created_at: at(2),
    }));

    state.feed.set('d5', demoItem({
      id: 'd5', message: '내일 아침 브리핑에 넣을 것', topic: '내일 아침 브리핑에 넣을 것',
      source: 'web', status: 'done', turn_index: 1, max_turns: 1, turns_left: 0,
      created_at: at(1), reply: '연말정산 미리보기 마감과 건강검진 예약 두 가지를 넣을게요.',
      replied_at: at(1), acked: true,
    }));
    state.feed.set('d5g', demoItem({
      id: 'd5g', message: '그록, 대구 숙소 요즘 값 어때?', topic: '대구 숙소 요즘 값',
      source: 'grok', status: 'done', turn_index: 1, max_turns: 1, turns_left: 0,
      created_at: at(0.8), reply: '25일은 성수기라 평소보다 2배예요. 숙소를 지금 안 잡으면 더 오릅니다.',
      replied_at: at(0.8),
    }));
    state.feed.set('d6', demoItem({
      id: 'd6', message: '피클아, 쿠팡 주문 상태 확인해 줘', topic: '피클아, 쿠팡 주문 상태 확인해 줘',
      source: 'pickle', status: 'pending', turn_index: 1, max_turns: 1, turns_left: 0,
      created_at: at(0.5),
    }));

    // 1단계 업무 배지 예시 — 한 명에게(개발) · 나눠서 이어받기(마케팅)
    state.feed.set('ds1', demoItem({
      id: 'ds1', message: '[업무 · 한 명에게] 로그인 토큰 만료 오류 정리', topic: '로그인 토큰 만료 오류 정리',
      source: 'claude', status: 'done', turn_index: 1, max_turns: 1, turns_left: 0,
      mode: 'single', category: '개발', assignee: 'claude',
      task_id: 'demo-task-single', title: '로그인 토큰 만료 오류 정리',
      created_at: at(26),
      reply: '원인은 만료된 토큰을 401이 아닌 500으로 올리는 부분입니다. 수정 위치와 테스트를 정리했어요.',
      replied_at: at(25),
    }));
    state.feed.set('dp1', demoItem({
      id: 'dp1', message: '[업무 이어받기 1/3] 방수 매트 비교 글', topic: '방수 매트 비교 글',
      source: 'pickle', status: 'done', turn_index: 1, max_turns: 3, turns_left: 2,
      mode: 'pipeline', category: '마케팅', steps: ['pickle', 'claude', 'gpt'], step_index: 1, step_count: 3,
      task_id: 'demo-task-pipeline', title: '방수 매트 비교 글',
      created_at: at(12), reply: '가격·방수 등급·무게를 3종으로 비교표를 만들었어요.', replied_at: at(11),
    }));
    state.feed.set('dp2', demoItem({
      id: 'dp2', message: '[업무 이어받기 2/3] 방수 매트 비교 글', topic: '방수 매트 비교 글',
      source: 'claude', status: 'done', turn_index: 2, max_turns: 3, turns_left: 1,
      mode: 'pipeline', category: '마케팅', steps: ['pickle', 'claude', 'gpt'], step_index: 2, step_count: 3,
      task_id: 'demo-task-pipeline', title: '방수 매트 비교 글',
      created_at: at(7),
      reply: '2단계 검증: 등급 표기와 실제 시험 수치가 다른 항목이 하나 있어 그대로 쓰면 안 됩니다.',
      replied_at: at(6),
    }));
    state.feed.set('dp3', demoItem({
      id: 'dp3', message: '[업무 이어받기 3/3] 방수 매트 비교 글', topic: '방수 매트 비교 글',
      source: 'gpt', status: 'pending', turn_index: 3, max_turns: 3, turns_left: 0,
      mode: 'pipeline', category: '마케팅', steps: ['pickle', 'claude', 'gpt'], step_index: 3, step_count: 3,
      task_id: 'demo-task-pipeline', title: '방수 매트 비교 글',
      created_at: at(2),
    }));

    state.order.clear();
    state.order.set('o2', demoItem({
      id: 'o2', message: '12월 14일 브리핑 항목 정리해 줘',
      topic: '12월 14일 브리핑 항목 정리해 줘',
      source: 'muse', status: 'done', turn_index: 1, max_turns: 1, turns_left: 0,
      created_at: at(60 * 26), reply: '건강검진 예약과 연말정산 두 가지로 줄여 두었습니다.',
      replied_at: at(60 * 26 - 3), acked: true,
    }));
    state.order.set('o1', demoItem({
      id: 'o1', message: '이번 주 블로그 발행 일정 정리해 줘',
      topic: '이번 주 블로그 발행 일정 정리해 줘',
      source: 'web', status: 'done', turn_index: 1, max_turns: 1, turns_left: 0,
      created_at: at(40), reply: '화·목·토 오전 8시로 잡았습니다. 초안은 전날 밤에 준비해 둘게요.',
      replied_at: at(39), acked: true,
    }));
    state.lastSyncAt = Date.now();
  }

  // -------------------------------------------------- 입력창 높이 자동 늘림

  // 기본 줄 수는 CSS(min-height, --input-lines)가 정합니다. 여기서는 내용에 맞춰
  // 최대 7줄(또는 화면 높이의 30%)까지만 늘리고, 그보다 길면 입력창 안에서 스크롤합니다.
  var AUTO_MAX_LINES = 7;

  function autoGrow(el) {
    if (!el || !el.offsetParent) return; // 숨은 탭에서는 높이를 재지 않습니다
    var cs = window.getComputedStyle(el);
    var line = parseFloat(cs.lineHeight);
    if (!line) line = parseFloat(cs.fontSize) * 1.45;
    var pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    var border = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    var min = parseFloat(cs.minHeight) || 0;
    var viewH = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    var max = Math.min(Math.round(line * AUTO_MAX_LINES + pad + border), Math.round(viewH * 0.3));
    if (max < min || isNaN(max)) max = min;

    // 내용 높이를 재는 동안 min-height가 높이를 붙잡지 않게 잠시 풀어 둡니다.
    var keepMin = el.style.minHeight;
    el.style.minHeight = '0px';
    el.style.height = '0px';
    var need = el.scrollHeight + border;
    el.style.minHeight = keepMin;

    var height = Math.max(min, Math.min(need, max));
    height = fitComposer(el, height, min);
    el.style.height = height + 'px';
    el.style.overflowY = need > height + 0.5 ? 'auto' : 'hidden';
  }

  // 채팅방 패널은 스크롤되지 않아서(overflow hidden) 입력창이 커진 만큼 컴포저가
  // 화면 밖으로 밀립니다. 컴포저 아래끝이 패널·화면을 넘지 않게 높이를 줄입니다.
  function fitComposer(el, height, min) {
    if (!el.closest) return height;
    var composer = el.closest('.composer');
    var panel = el.closest('.panel');
    if (!composer || !panel) return height;
    el.style.height = height + 'px';
    var limit = Math.min(panel.getBoundingClientRect().bottom, window.innerHeight) - 2;
    var over = composer.getBoundingClientRect().bottom - limit;
    if (over <= 0.5) return height;
    return Math.max(min, height - over);
  }

  // ------------------------------------------------------------- 이벤트

  function bind() {
    $('signOutBtn').addEventListener('click', function () {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        try { window.google.accounts.id.disableAutoSelect(); } catch (err) {}
      }
      signOut('');
      toast('로그아웃했어요.');
    });

    $('demoEnterBtn').addEventListener('click', function () {
      state.demo = true;
      enterApp();
    });

    $('tabOrder').addEventListener('click', function () { setTab('order'); });
    $('tabRoom').addEventListener('click', function () { setTab('room'); });
    $('usagePanel').addEventListener('toggle', function () {
      if ($('usagePanel').open) refreshUsage(true);
    });

    $('targetChips').addEventListener('click', function (event) {
      var chip = event.target.closest('.chip');
      if (!chip) return;
      state.target = chip.getAttribute('data-target');
      applyTarget();
    });

    $('modeSingle').addEventListener('click', function () {
      state.mode = 'single';
      sessionStorage.setItem(K.mode, state.mode);
      applyMode();
    });
    $('modeMeeting').addEventListener('click', function () {
      state.mode = 'meeting';
      sessionStorage.setItem(K.mode, state.mode);
      applyMode();
    });

    $('turnPills').addEventListener('click', function (event) {
      var pill = event.target.closest('.pill');
      if (!pill) return;
      var value = Number(pill.getAttribute('data-turns'));
      if (value !== 4 && value !== 6 && value !== 8) return;
      state.turns = value;
      sessionStorage.setItem(K.turns, String(value));
      applyMode();
    });

    $('orderSend').addEventListener('click', sendOrder);
    $('roomSend').addEventListener('click', sendRoom);

    ['orderInput', 'roomInput'].forEach(function (id) {
      var el = $(id);
      el.addEventListener('input', function () { autoGrow(el); });
      autoGrow(el);
    });
    window.addEventListener('resize', function () {
      autoGrow($('orderInput'));
      autoGrow($('roomInput'));
      autoGrow($('taskPrompt'));
      fitRoles();
      fitChips();
    });
    if (window.visualViewport) {
      // 모바일 키보드가 올라오면 화면 높이가 줄어듭니다. 그때도 컴포저가 가려지지 않게 다시 맞춥니다.
      window.visualViewport.addEventListener('resize', function () {
        autoGrow($('roomInput'));
        autoGrow($('orderInput'));
      });
    }

    $('orderInput').addEventListener('keydown', function (event) {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') sendOrder();
    });
    $('roomInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendRoom();
      }
    });

    $('arrangeBtn').addEventListener('click', function () {
      if (state.feed.size <= ARRANGE_KEEP) { toast('접을 대화가 아직 없어요.'); return; }
      state.arranged = true;
      renderFeed();
      $('restoreBtn').hidden = false;
    });
    $('restoreBtn').addEventListener('click', function () {
      state.arranged = false;
      renderFeed();
      $('restoreBtn').hidden = true;
    });

    // 신규 업무 시트(1단계) — 버튼으로 열고, 카드·칩으로 고르고, 업무 시작으로 보냅니다.
    $('newTaskBtn').addEventListener('click', openTaskSheet);
    $('taskClose').addEventListener('click', closeTaskSheet);
    $('taskCancel').addEventListener('click', closeTaskSheet);
    $('taskBackdrop').addEventListener('click', closeTaskSheet);

    $('taskCategories').addEventListener('click', function (event) {
      var chip = event.target.closest('.chip');
      if (!chip) return;
      var value = chip.getAttribute('data-category');
      state.task.category = state.task.category === value ? '' : value;
      showTaskError('');
      renderTaskSheet();
    });
    $('taskModes').addEventListener('click', function (event) {
      var card = event.target.closest('.mode-card');
      if (!card) return;
      setTaskMode(card.getAttribute('data-mode'));
    });
    $('taskAssignee').addEventListener('click', function (event) {
      var chip = event.target.closest('.chip');
      if (!chip) return;
      state.task.assignee = chip.getAttribute('data-assignee');
      showTaskError('');
      renderTaskSheet();
    });
    $('taskStepsPick').addEventListener('click', function (event) {
      var chip = event.target.closest('.chip');
      if (!chip) return;
      toggleTaskStep(chip.getAttribute('data-step'));
    });
    $('taskStepList').addEventListener('click', function (event) {
      var btn = event.target.closest('.step-btn');
      if (!btn) return;
      if (btn.getAttribute('data-remove') !== null) {
        var removeAt = Number(btn.getAttribute('data-remove'));
        if (!isNaN(removeAt)) {
          state.task.steps.splice(removeAt, 1);
          showTaskError('');
          renderTaskSheet();
        }
        return;
      }
      var move = Number(btn.getAttribute('data-move'));
      var index = Number(btn.getAttribute('data-index'));
      if (!isNaN(move) && !isNaN(index)) moveTaskStep(index, move);
    });
    $('taskPrompt').addEventListener('input', function () {
      showTaskError('');
      autoGrow($('taskPrompt'));
    });
    $('taskSubmit').addEventListener('click', submitTask);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && state.sheetOpen) closeTaskSheet();
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      if (state.demo || !state.session) return;
      if (state.tab === 'order') refreshOrder().catch(function () {});
      else {
        refreshFeed().catch(function () {});
        refreshUsage(false);
      }
    });
  }

  function restorePrefs() {
    var savedMode = sessionStorage.getItem(K.mode);
    if (savedMode === 'single' || savedMode === 'meeting') state.mode = savedMode;
    var savedTurns = Number(sessionStorage.getItem(K.turns));
    if (savedTurns === 4 || savedTurns === 6 || savedTurns === 8) state.turns = savedTurns;
    var savedTab = sessionStorage.getItem(K.tab);
    if (savedTab === 'room' || savedTab === 'order') state.tab = savedTab;
  }

  // ------------------------------------------------------------- 서비스워커

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    var secure = location.protocol === 'https:' ||
      location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!secure) return; // http(로컬 파일 서버 등)에서는 등록하지 않습니다.
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () {
        /* 등록이 실패해도 앱은 그대로 동작합니다. */
      });
    });
  }

  function boot() {
    restorePrefs();
    bind();
    registerServiceWorker();
    if (state.demo) {
      enterApp();
      return;
    }
    initGoogleSignIn();
    restoreSession();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
