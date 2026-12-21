/*
 * Предзагрузка встроенного клиента mumble-web для приложения «Дивизион 63 · Mumble».
 *
 * Делает четыре вещи до старта клиента:
 *   1) подменяет микрофон на тишину — приложение только слушает эфир;
 *   2) вставляет общую регулировку громкости в аудиовыход Mumble;
 *   3) запоминает аудиоконтексты, чтобы включить звук после первого жеста;
 *   4) умеет отдавать декодированный звук для трансляции в сеть
 *      (захват идёт до регулятора громкости, поэтому локальный mute
 *      не делает интернет-трансляцию тихой).
 */
(function () {
  'use strict';

  var STORAGE_VOLUME = 'dvz.mumble.volume.v1';
  var STORAGE_MUTED = 'dvz.mumble.muted.v1';

  var volume = 100;
  var muted = false;

  try {
    var savedVolume = window.localStorage.getItem(STORAGE_VOLUME);
    if (savedVolume !== null) {
      var parsed = Number(savedVolume);
      if (isFinite(parsed)) volume = Math.max(0, Math.min(100, parsed));
    }
    muted = window.localStorage.getItem(STORAGE_MUTED) === '1';
  } catch (error) {
    /* приватный режим — работаем со значениями по умолчанию */
  }

  function gainValue() {
    if (muted) return 0;
    return Math.pow(volume / 100, 2);
  }

  window.__dvzVolume = function () {
    return volume;
  };

  window.__dvzMuted = function () {
    return muted;
  };

  function applyGain() {
    var masters = window.__dvzMasters || [];
    var value = gainValue();

    masters.forEach(function (entry) {
      if (!entry || !entry.gain) return;
      try {
        entry.gain.gain.value = value;
      } catch (error) {
        /* контекст уже закрыт */
      }
    });
  }

  window.__dvzSetVolume = function (next) {
    var parsed = Number(next);
    if (!isFinite(parsed)) return;

    volume = Math.max(0, Math.min(100, parsed));
    if (volume > 0) muted = false;

    try {
      window.localStorage.setItem(STORAGE_VOLUME, String(volume));
      window.localStorage.setItem(STORAGE_MUTED, muted ? '1' : '0');
    } catch (error) {
      /* ничего не сохраняем */
    }

    applyGain();
  };

  window.__dvzSetMuted = function (next) {
    muted = Boolean(next);

    try {
      window.localStorage.setItem(STORAGE_MUTED, muted ? '1' : '0');
    } catch (error) {
      /* ничего не сохраняем */
    }

    applyGain();
  };

  window.__dvzToggleMuted = function () {
    window.__dvzSetMuted(!muted);
    return muted;
  };

  var OrigAudioContext = window.AudioContext || window.webkitAudioContext;

  if (OrigAudioContext) {
    var originalDestinationGetter = null;

    function WrappedAudioContext() {
      // Всё приложение должно работать с одним общим контекстом.
      // Иначе mumble-web декодирует голос в один контекст, а трансляция
      // снимает звук с другого — в эфир уходит тишина.
      if (window.__dvzSharedContext) return window.__dvzSharedContext;

      var context = new OrigAudioContext(...arguments);
      window.__dvzSharedContext = context;
      window.__dvzAudioContexts = window.__dvzAudioContexts || [];
      window.__dvzAudioContexts.push(context);
      return context;
    }

    WrappedAudioContext.prototype = OrigAudioContext.prototype;
    window.AudioContext = WrappedAudioContext;
    window.webkitAudioContext = WrappedAudioContext;

    /*
     * Громкость Mumble: клиент подключает голос к audioContext.destination.
     * Возвращаем вместо него собственную «шину», а настоящий выход прячем
     * за регулятором громкости. Шина нужна ещё и трансляции: она снимает
     * звук до регулятора, поэтому локальный mute не влияет на эфир в сети.
     *
     * В Chrome getter destination живёт на BaseAudioContext.prototype,
     * а не на AudioContext.prototype, поэтому ищем его по цепочке
     * прототипов и ставим свой getter на прототип конкретного класса.
     */
    function ensureOutput(context) {
      if (context.__dvzBus) return context.__dvzBus;

      if (!originalDestinationGetter) {
        throw new Error('audio destination is not patchable');
      }

      var realDestination = context.__dvzRealDestination || originalDestinationGetter.call(context);

      var bus = context.createGain();
      bus.gain.value = 1;

      var master = context.createGain();
      master.gain.value = gainValue();

      bus.connect(master);
      master.connect(realDestination);

      context.__dvzBus = bus;
      context.__dvzMasterGain = master;
      context.__dvzRealDestination = realDestination;
      window.__dvzMasters = window.__dvzMasters || [];
      window.__dvzMasters.push({ context: context, gain: master });

      return bus;
    }

    window.__dvzEnsureOutput = ensureOutput;

    try {
      var owner = OrigAudioContext.prototype;
      var descriptor = null;

      while (owner && !descriptor) {
        descriptor = Object.getOwnPropertyDescriptor(owner, 'destination');
        if (!descriptor) owner = Object.getPrototypeOf(owner);
      }

      if (descriptor && descriptor.get) {
        originalDestinationGetter = descriptor.get;

        Object.defineProperty(OrigAudioContext.prototype, 'destination', {
          configurable: true,
          enumerable: descriptor.enumerable,
          get: function () {
            return ensureOutput(this);
          }
        });
      }
    } catch (error) {
      originalDestinationGetter = null;
      /* браузер не дал заменить destination — громкость будет системной */
    }
  }

  /* ── Захват звука для трансляции ─────────────────────── */

  var CAPTURE_RATE = 24000;

  function pickOutputContext() {
    var contexts = window.__dvzAudioContexts || [];
    var fallback = null;

    for (var i = 0; i < contexts.length; i += 1) {
      var context = contexts[i];
      if (!context || context.__dvzSilent) continue;
      if (context.__dvzBus) return context;
      if (!fallback) fallback = context;
    }

    return fallback;
  }

  function makeResampler(inputRate, outputRate) {
    var step = inputRate / outputRate;
    var position = 0;

    return function (input) {
      if (input.length < 2) return new Float32Array(0);

      var output = new Float32Array(Math.ceil(input.length / step) + 2);
      var count = 0;
      var i = position;

      while (i < input.length - 1) {
        var index = Math.floor(i);
        var fraction = i - index;
        output[count] = input[index] * (1 - fraction) + input[index + 1] * fraction;
        count += 1;
        i += step;
      }

      position = i - input.length;
      return output.subarray(0, count);
    };
  }

  window.__dvzCaptureStart = function (onChunk) {
    if (typeof onChunk !== 'function') return false;

    if (window.__dvzCapture) {
      window.__dvzCapture.callback = onChunk;
      return true;
    }

    var context = pickOutputContext();
    if (!context) {
      window.__dvzCaptureError = 'no audio context for capture';
      return false;
    }

    try {
      var bus = window.__dvzEnsureOutput(context);

      // 1024 сэмпла — примерно 21 мс при 48 кГц: минимальная задержка
      // захвата; колбэк лёгкий, поэтому частота сообщений не мешает.
      var processor = context.createScriptProcessor(1024, 2, 1);
      var mute = context.createGain();
      mute.gain.value = 0;

      bus.connect(processor);
      processor.connect(mute);
      mute.connect(context.__dvzRealDestination);

      var resample = makeResampler(context.sampleRate, CAPTURE_RATE);

      processor.onaudioprocess = function (event) {
        var entry = window.__dvzCapture;
        if (!entry || !entry.callback) return;

        var buffer = event.inputBuffer;
        var channels = buffer.numberOfChannels;
        var length = buffer.length;
        var mono = new Float32Array(length);

        if (channels === 1) {
          mono.set(buffer.getChannelData(0));
        } else {
          for (var c = 0; c < channels; c += 1) {
            var data = buffer.getChannelData(c);
            for (var i = 0; i < length; i += 1) mono[i] += data[i];
          }
          for (var j = 0; j < length; j += 1) mono[j] /= channels;
        }

        var resampled = resample(mono);
        if (resampled.length === 0) return;

        var pcm = new Int16Array(resampled.length);
        for (var k = 0; k < resampled.length; k += 1) {
          var value = Math.max(-1, Math.min(1, resampled[k]));
          pcm[k] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
        }

        entry.callback(pcm, CAPTURE_RATE);
      };

      window.__dvzCapture = {
        context: context,
        processor: processor,
        mute: mute,
        callback: onChunk,
        sampleRate: CAPTURE_RATE
      };

      if (context.state === 'suspended') {
        context.resume().catch(function () {
          /* запустится после жеста */
        });
      }

      return true;
    } catch (error) {
      window.__dvzCapture = null;
      window.__dvzCaptureError = String(error && error.message || error);
      return false;
    }
  };

  window.__dvzCaptureStop = function () {
    var entry = window.__dvzCapture;
    window.__dvzCapture = null;

    if (!entry) return;

    try { entry.processor.onaudioprocess = null; } catch (error) { }
    try { entry.processor.disconnect(); } catch (error) { }
    try { entry.mute.disconnect(); } catch (error) { }
    try { entry.context.__dvzBus.disconnect(entry.processor); } catch (error) { }
  };

  window.__dvzCaptureActive = function () {
    return Boolean(window.__dvzCapture);
  };

  window.__dvzResumeAudio = function () {
    var contexts = window.__dvzAudioContexts || [];
    var pending = [];

    contexts.forEach(function (context) {
      if (!context || context.state !== 'suspended') return;
      try {
        pending.push(context.resume().catch(function () {
          /* браузер всё ещё ждёт жест */
        }));
      } catch (error) {
        /* контекст уже закрыт */
      }
    });

    return Promise.all(pending);
  };

  window.__dvzAudioSuspended = function () {
    var contexts = window.__dvzAudioContexts || [];
    return contexts.some(function (context) {
      return context && context.state === 'suspended';
    });
  };

  function resumeOnGesture() {
    window.__dvzResumeAudio();
  }

  ['pointerdown', 'keydown', 'touchstart'].forEach(function (type) {
    window.addEventListener(type, resumeOnGesture, { passive: true, capture: true });
  });

  // Тихий «микрофон»: клиент не запрашивает доступ к настоящему микрофону.
  function silentStream() {
    if (!OrigAudioContext) return null;

    // Отдельный «микрофонный» контекст: он не должен становиться общим
    // контекстом вывода, иначе захват эфира примет его за тишину.
    var context = new OrigAudioContext();
    context.__dvzSilent = true;

    window.__dvzAudioContexts = window.__dvzAudioContexts || [];
    window.__dvzAudioContexts.push(context);
    var destination = context.createMediaStreamDestination();
    var oscillator = context.createOscillator();
    var gain = context.createGain();

    gain.gain.value = 0;
    oscillator.connect(gain);
    gain.connect(destination);
    oscillator.start();

    window.__dvzSilentContext = context;
    window.__dvzSilentOscillator = oscillator;

    if (context.state === 'suspended') {
      context.resume().catch(function () {
        /* включится после жеста */
      });
    }

    return destination.stream;
  }

  try {
    if (!navigator.mediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: {},
        configurable: true
      });
    }
  } catch (error) {
    /* некоторые браузеры не дают менять объект */
  }

  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    var originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

    navigator.mediaDevices.getUserMedia = function (constraints) {
      if (!constraints || !constraints.audio) {
        return originalGetUserMedia(constraints);
      }

      try {
        var stream = silentStream();
        if (stream) return Promise.resolve(stream);
      } catch (error) {
        /* ниже вернём обычный запрос, чтобы клиент показал понятную ошибку */
      }

      return originalGetUserMedia(constraints);
    };
  }
}());
