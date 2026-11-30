"use strict";

// Shared component catalog and bindings. Each page supplies its own state and action handler.
window.createA2uiRenderer = function (state, fireAction, options = {}) {
  // A replaced component may still have a queued click event. Only buttons
  // from the latest component snapshot are allowed to submit actions.
  let generation = 0;
  const renderedPaths = new Map();
  const liveBindings = [];
  // Keep the legacy slash-as-root read alias for existing surfaces.
  function tokens(path) {
    if (typeof path !== "string" || !path.startsWith("/") || /~(?![01])/.test(path)) return null;
    const parts = path.slice(1).split("/").map(s => s.replace(/~1/g, "/").replace(/~0/g, "~"));
    if (parts.some(key => key === "__proto__" || key === "prototype" || key === "constructor")) return null;
    return parts;
  }
  function isObject(value) {
    return value !== null && typeof value === "object";
  }
  if (!isObject(state.localModel) || Array.isArray(state.localModel)) state.localModel = {};
  function put(obj, key, value) {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
  }
  function validKey(obj, key) {
    return !Array.isArray(obj) || (/^(0|[1-9][0-9]*)$/.test(key) && Number(key) < obj.length);
  }
  function pointerGet(obj, path) {
    if (path === "" || path === "/") return obj;
    const segs = tokens(path);
    if (!segs) return undefined;
    for (const key of segs) {
      if (!isObject(obj) || !validKey(obj, key) || !Object.hasOwn(obj, key)) return undefined;
      obj = obj[key];
    }
    return obj;
  }
  function pointerSet(obj, path, value) {
    const segs = tokens(path);
    if (!segs || segs.length === 0 || path === "/" || !isObject(obj) ||
        segs.some(key => key === "__proto__" || key === "prototype" || key === "constructor")) return false;
    // Check the complete traversal before creating intermediate objects, so
    // a rejected array index cannot leave a partially-mutated model behind.
    let current = obj;
    for (let i = 0; i < segs.length - 1; i++) {
      const key = segs[i];
      if (!validKey(current, key)) return false;
      if (!Object.hasOwn(current, key) || !isObject(current[key])) {
        current = null;
        break;
      }
      current = current[key];
    }
    if (current !== null && !validKey(current, segs[segs.length - 1])) return false;
    current = obj;
    for (let i = 0; i < segs.length; i++) {
      const key = segs[i];
      if (!validKey(current, key)) return false;
      if (i === segs.length - 1) put(current, key, value);
      else {
        if (!Object.hasOwn(current, key) || !isObject(current[key])) put(current, key, {});
        current = current[key];
      }
    }
    return true;
  }
  function canSetPointer(obj, path) {
    const segs = tokens(path);
    if (!segs || segs.length === 0 || path === "/" || !isObject(obj) ||
        segs.some(key => key === "__proto__" || key === "prototype" || key === "constructor")) return false;
    let current = obj;
    for (let i = 0; i < segs.length; i++) {
      const key = segs[i];
      if (!validKey(current, key)) return false;
      if (i === segs.length - 1) return true;
      if (!Object.hasOwn(current, key) || !isObject(current[key])) return true;
      current = current[key];
    }
    return false;
  }
  function deepMerge(dst, src) {
    for (const [key, value] of Object.entries(src || {})) {
      if (key === "__proto__" || key === "prototype" || key === "constructor") continue;
      const previous = Object.hasOwn(dst, key) ? dst[key] : undefined;
      if (isObject(value) && !Array.isArray(value) && isObject(previous) && !Array.isArray(previous)) {
        deepMerge(previous, value);
      } else {
        put(dst, key, value);
      }
    }
    return dst;
  }

  function getBinding(value) {
    if (!isObject(value) || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 1 || (keys[0] !== "@path" && keys[0] !== "@local")) return null;
    const path = value[keys[0]];
    if (typeof path !== "string" || path.length < 2 || path.length > 512) return null;
    if (keys[0] === "@local") {
      const localPath = "/" + path.replace(/^\/+/, "");
      if (localPath === "/" || !localPath.startsWith("/local/") || !tokens(localPath)) return null;
      return { source: keys[0], path: localPath };
    }
    if (!tokens(path)) return null;
    return { source: keys[0], path };
  }

  function readSourceValue(source, path) {
    if (source === "@path") {
      // @path bindings that point to /local/... are resolved against the
      // local model as a fallback, so checks can reference locally-bound values.
      const val = pointerGet(state.dataModel, path);
      if (val !== undefined) return val;
      if (path.startsWith("/local/")) return pointerGet(state.localModel, path);
      return undefined;
    }
    if (source === "@local") return pointerGet(state.localModel, path);
    return undefined;
  }
  // --- Built-in function evaluators (Phase 5) ---
  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const basicFunctions = {
    required(args) {
      const v = resolveDynamic(args?.value);
      return { valid: v !== "" && v != null && (!Array.isArray(v) || v.length > 0) };
    },
    regex(args) {
      const v = String(resolveDynamic(args?.value) ?? "");
      try { return { valid: new RegExp(args?.pattern).test(v) }; }
      catch { return { valid: false }; }
    },
    length(args) {
      const v = resolveDynamic(args?.value);
      const len = Array.isArray(v) ? v.length : String(v ?? "").length;
      if (args?.min != null && len < args.min) return { valid: false };
      if (args?.max != null && len > args.max) return { valid: false };
      return { valid: true };
    },
    numeric(args) {
      const v = Number(resolveDynamic(args?.value));
      if (!Number.isFinite(v)) return { valid: false };
      if (args?.min != null && v < args.min) return { valid: false };
      if (args?.max != null && v > args.max) return { valid: false };
      return { valid: true };
    },
    email(args) {
      return { valid: emailRe.test(String(resolveDynamic(args?.value) ?? "")) };
    },
    formatString(args) {
      const tmpl = String(args?.value ?? "");
      return tmpl.replace(/\$\{([^}]+)\}/g, (_, p) => String(resolveDynamic({ "@path": p }) ?? ""));
    },
    formatNumber(args) {
      const v = Number(resolveDynamic(args?.value));
      const d = args?.decimals ?? 0;
      if (!Number.isFinite(v)) return "";
      return args?.grouping ? v.toLocaleString("en", { minimumFractionDigits: d, maximumFractionDigits: d }) : v.toFixed(d);
    },
    formatCurrency(args) {
      const v = Number(resolveDynamic(args?.value));
      if (!Number.isFinite(v)) return "";
      try { return v.toLocaleString("en", { style: "currency", currency: args?.currency }); }
      catch { return String(v); }
    },
    formatDate(args) {
      return String(resolveDynamic(args?.value) ?? "");
    },
    pluralize(args) {
      const n = Number(resolveDynamic(args?.value));
      return n === 1 ? args?.one : args?.other;
    },
    and(args) {
      const vs = Array.isArray(args?.values) ? args.values : [];
      return { valid: vs.every(c => toBool(evaluateFunctionCall(c))) };
    },
    or(args) {
      const vs = Array.isArray(args?.values) ? args.values : [];
      return { valid: vs.some(c => toBool(evaluateFunctionCall(c))) };
    },
    not(args) {
      return { valid: !toBool(evaluateFunctionCall(args?.value)) };
    },
    openUrl(args) {
      if (typeof args?.url === "string") {
        try { if (typeof window !== "undefined" && window.open) window.open(args.url, "_blank", "noopener"); }
        catch {}
      }
      return null;
    },
    // v3.x franky extension -- sandboxRpc: POST to /a2ui/rpc for
    // LLM-free backend calls to sandboxed Python services.
    // Returns null (async); the SSE updateDataModel from the
    // server updates the data model and components re-render.
    sandboxRpc(args) {
      if (typeof fetch !== "function") return null;
      const payload = args || {};
      // Deep-resolve @path/@local refs in nested objects before POSTing.
      // resolveDynamic only handles top-level @path bindings (single-key objects);
      // sandboxRpc args often have nested objects like {arguments: {text: {@path: "/echo/input"}}}.
      function deepResolve(v) {
        if (v == null || typeof v !== "object") return v;
        const keys = Object.keys(v);
        // @path/@local binding: resolve from the data model.
        if (keys.length === 1 && (keys[0] === "@path" || keys[0] === "@local") && typeof v[keys[0]] === "string") {
          const binding = getBinding(v);
          if (!binding) return v;
          const r = read(binding.source, binding.path);
          return r == null ? null : (typeof r === "object" ? JSON.parse(JSON.stringify(r)) : r);
        }
        // Recursively resolve nested objects.
        const out = {};
        for (const [k, val] of Object.entries(v)) out[k] = deepResolve(val);
        return out;
      }
      const resolved = deepResolve(payload);
      fetch("/a2ui/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(resolved),
      }).catch((e) => console.error("sandboxRpc POST failed", e));
      return null;
    },
  };
  function toBool(v) {
    if (v == null) return false;
    if (typeof v === "boolean") return v;
    if (typeof v === "object" && "valid" in v) return !!v.valid;
    return !!v;
  }
  function evaluateFunctionCall(fc) {
    if (!isObject(fc) || typeof fc["@call"] !== "string") return null;
    const name = fc["@call"];
    const fn = basicFunctions[name];
    if (!fn) return null;
    try { return fn(fc.args); } catch { return null; }
  }

  // Evaluate all @checks on a component. Returns {valid: bool, messages: string[]}.
  function evaluateChecks(def) {
    const checks = Array.isArray(def["@checks"]) ? def["@checks"] : [];
    const messages = [];
    let allValid = true;
    for (const check of checks) {
      if (!isObject(check) || !isObject(check.condition)) continue;
      const cond = check.condition;
      let result = null;
      if (cond["@call"]) {
        result = evaluateFunctionCall(cond);
      } else if (cond["@path"] || cond["@local"]) {
        const binding = getBinding(cond);
        if (binding) result = readSourceValue(binding.source, binding.path);
      }
      const isValid = toBool(result);
      if (!isValid) {
        allValid = false;
        if (typeof check.message === "string") messages.push(check.message);
      }
    }
    return { valid: allValid, messages };
  }

  // Display check error messages in an error element below the component.
  function createCheckErrorElement(def) {
    const el = document.createElement("div");
    el.className = "a2-checks-errors";
    el.setAttribute("role", "alert");
    el.dataset.componentId = def.id;
    el.style.display = "none";
    return el;
  }

  function updateCheckErrors(def, errorEl) {
    const result = evaluateChecks(def);
    if (result.valid) {
      errorEl.style.display = "none";
      errorEl.textContent = "";
    } else {
      errorEl.style.display = "";
      errorEl.textContent = result.messages.join("\n");
    }
    return result.valid;
  }

  // Apply @accessibility attributes to a rendered DOM element.
  function applyAccessibility(el, def) {
    if (!isObject(def["@accessibility"])) return;
    const a11y = def["@accessibility"];
    if (a11y.label != null) el.setAttribute("aria-label", renderDynamic(a11y.label));
    if (a11y.description != null) el.setAttribute("aria-description", renderDynamic(a11y.description));
    if (typeof a11y.live === "string") el.setAttribute("aria-live", a11y.live);
    if (a11y.hidden === true) el.setAttribute("aria-hidden", "true");
  }

  function resolveDynamic(v, read = readSourceValue) {
    if (v == null) return "";
    if (typeof v === "string") return v;
    if (typeof v === "object") {
      const keys = Object.keys(v);
      // @call function binding (Phase 5)
      if (keys.length >= 1 && keys.includes("@call") && typeof v["@call"] === "string") {
        const result = evaluateFunctionCall(v);
        if (result == null) return "";
        if (typeof result === "object" && "valid" in result) return String(result.valid);
        return String(result);
      }
      if (keys.length === 1 && (keys[0] === "@path" || keys[0] === "@local") && typeof v[keys[0]] === "string") {
        const binding = getBinding(v);
        if (!binding) return "";
        const r = read(binding.source, binding.path);
        if (r == null) return "";
        return typeof r === "object" ? JSON.stringify(r) : String(r);
      }
    }
    return String(v);
  }
  function resolveVisible(value) {
    if (typeof value === "boolean") return value;
    const binding = getBinding(value);
    if (!binding) return true;
    const resolved = readSourceValue(binding.source, binding.path);
    return resolved === true;
  }

  function readRenderedValue(source, path) {
    const key = source + path;
    if (!renderedPaths.has(key)) {
      const parts = path === "" || path === "/" ? [] : tokens(path);
      if (parts) renderedPaths.set(key, { source, parts });
    }
    return readSourceValue(source, path);
  }
  const renderDynamic = v => resolveDynamic(v, readRenderedValue);

  // Resolve an action context: {"k": {"@path": "/..."}} → {"k": value}
  function resolveContext(ctx) {
    const out = Object.create(null);
    for (const [k, v] of Object.entries(ctx || {})) {
      const binding = getBinding(v);
      // Local model reads are intentionally excluded from agent actions; callers
      // must pass a literal if they explicitly intend to submit a value.
      out[k] = binding && binding.source === "@path" ? readSourceValue(binding.source, binding.path) : v;
    }
    return out;
  }

  let surfaceRoot = null;
  function applyLocalAction(action) {
    if (!isObject(action) || Array.isArray(action)) return false;
    const operation = action.operation;
    const path = action.path;
    const parts = typeof path === "string" && path.length <= 512 ? tokens(path) : null;
    if (!parts || parts.length < 2 || parts[0] !== "local" || !isObject(state.localModel)) return false;
    const localPath = "/local/" + parts.slice(1).map(part => part.replace(/~/g, "~0").replace(/\//g, "~1")).join("/");
    if (operation === "setPath") {
      if (Object.keys(action).some(key => !["operation", "path", "value"].includes(key)) ||
          Object.keys(action).length !== 3) return false;
      const value = action.value;
      if (value === null || typeof value === "string" || typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1000000)) {
        pointerSet(state.localModel, localPath, value);
        return true;
      }
      return false;
    }
    if (operation === "increment") {
      const current = pointerGet(state.localModel, localPath);
      const delta = action.delta === undefined ? 1 : action.delta;
      const min = action.min === undefined ? (action.max === undefined ? -1000000 : action.max) : action.min;
      const max = action.max === undefined ? (action.min === undefined ? 1000000 : action.min) : action.max;
      if ((action.min === undefined && action.max === undefined) ||
          Object.keys(action).some(key => !["operation", "path", "delta", "min", "max"].includes(key)) ||
          !Number.isSafeInteger(current) || Math.abs(current) > 1000000 ||
          !Number.isSafeInteger(delta) || Math.abs(delta) > 1000 ||
          !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max ||
          min < -1000000 || max > 1000000) return false;
      const next = Math.max(min, Math.min(max, current + delta));
      if (!Number.isSafeInteger(next) || Math.abs(next) > 1000000) return false;
      if (next === current) return false;
      pointerSet(state.localModel, localPath, next);
      return true;
    }
    return false;
  }

  // ── component renderers ───────────────────────────────────────────
  function boundedChildren(def) {
    if (!Array.isArray(def.children)) return [];
    const out = [];
    for (const child of def.children.slice(0, 512)) {
      if (typeof child === "string") {
        out.push(child);
      } else if (isObject(child) && typeof child.componentId === "string" && typeof child.path === "string") {
        // Template ChildList: expand from data model
        const items = pointerGet(state.dataModel, child.path);
        if (Array.isArray(items)) {
          for (let idx = 0; idx < items.length && out.length <= 512; idx++)
            out.push(child.componentId);
        }
      }
    }
    return out.slice(0, 512);
  }

  // Bound displayed text by UTF-8 bytes without splitting a surrogate pair.
  function boundedText(value, maxBytes) {
    let text = "";
    let bytes = 0;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (bytes + size > maxBytes) break;
      text += ch;
      bytes += size;
    }
    return text;
  }

  const tableText = value => boundedText(value, 512);
  const nonblankText = value => /[^ \t\r\n]/.test(value);
  const validTableName = value => typeof value === "string" && nonblankText(value) &&
    value.length <= 512 && tableText(value) === value;

  const badgeTones = new Set(["neutral", "info", "success", "warning", "error"]);
  const badgeText = value => typeof value === "string" && value.length <= 128 &&
    nonblankText(value) && boundedText(value, 128) === value ? value : "—";

  const alertTones = new Set(["info", "success", "warning", "error"]);
  const alertText = value => typeof value === "string" && value.length <= 512 &&
    nonblankText(value) ? value : "";

  // Apply v1.0 justify/align/weight flex properties to Row/Column elements.
  function applyFlexProps(el, def) {
    const justifyMap = {
      center: "center", end: "flex-end", start: "flex-start",
      spaceAround: "space-around", spaceBetween: "space-between",
      spaceEvenly: "space-evenly", stretch: "stretch",
    };
    const alignMap = {
      start: "flex-start", center: "center", end: "flex-end", stretch: "stretch",
    };
    if (def.justify && justifyMap[def.justify])
      el.style.justifyContent = justifyMap[def.justify];
    if (def.align && alignMap[def.align])
      el.style.alignItems = alignMap[def.align];
    if (typeof def.weight === "number" && Number.isFinite(def.weight) && def.weight > 0)
      el.style.flexGrow = String(def.weight);
  }

  // Validate URL scheme to prevent javascript: and other dangerous protocols.
  function safeUrl(url) {
    if (typeof url !== "string" || url.length === 0) return "";
    const stripped = url.replace(/^[\s\uFEFF\u00A0]+/, "");
    if (/^(https?:|data:image\/)/i.test(stripped)) return url;
    if (/^(\/|\.\.?\/)/i.test(stripped)) return url;
    if (/^#/i.test(stripped)) return url;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(stripped)) return url;
    return "";
  }

  // v1.0 icon name → Unicode glyph fallback (no external icon font dependency).
  const iconGlyphs = {
    accountCircle: "ⓐ", add: "+", arrowBack: "←", arrowForward: "→",
    attachFile: "Ὄe", calendarToday: "Ὄ5", call: "☎", camera: "὏7",
    check: "✓", close: "✗", delete: "Ὕ1", download: "⬇",
    edit: "✎", event: "Ὄ6", error: "⚠", fastForward: "⏩",
    favorite: "♥", favoriteOff: "♡", folder: "Ὄ1", help: "?",
    home: "⌂", info: "ℹ", locationOn: "Ὄd", lock: "ὑ2",
    lockOpen: "ὑ3", mail: "✉", menu: "≡", moreVert: "⋮",
    moreHoriz: "⋯", notificationsOff: "ὑ5", notifications: "ὑ4",
    pause: "⎋", payment: "Ὃ3", person: "὆4", phone: "☏",
    photo: "὏4", play: "▶", print: "⎙", refresh: "↻",
    rewind: "⏪", search: "ὐd", send: "὎8", settings: "⚙",
    share: "὎4", shoppingCart: "Ὥ2", skipNext: "⏭", skipPrevious: "⏮",
    star: "★", starHalf: "★", starOff: "☆", stop: "⏹",
    upload: "⬆", visibility: "ὄ1", visibilityOff: "ὄ1", volumeDown: "ὐ9",
    volumeMute: "ὐ7", volumeOff: "ὐ7", volumeUp: "ὐa", warning: "⚠",
  };

  const renderers = {
    Column(def, render) {
      const el = document.createElement("div");
      el.className = "a2-column a2-card";
      applyFlexProps(el, def);
      for (const kid of boundedChildren(def)) render(kid, el);
      return el;
    },
    Row(def, render) {
      const el = document.createElement("div");
      el.className = "a2-row";
      applyFlexProps(el, def);
      for (const kid of boundedChildren(def)) render(kid, el);
      return el;
    },
    Text(def) {
      const el = document.createElement("p");
      el.className = "a2-text";
      const variant = typeof def.variant === "string" ? def.variant : "body";
      if (variant === "caption") el.className += " a2-text-caption";
      el.textContent = renderDynamic(def.text);
      applyAccessibility(el, def);
      return el;
    },
    Badge(def) {
      const el = document.createElement("span");
      const tone = badgeTones.has(def.tone) ? def.tone : "neutral";
      el.className = "a2-badge a2-badge-" + tone;
      const binding = getBinding(def.label);
      if (binding) {
        el.setAttribute("role", "status");
        const refresh = () => {
          const text = badgeText(readSourceValue(binding.source, binding.path));
          if (el.textContent !== text) el.textContent = text;
        };
        refresh();
        liveBindings.push({ source: binding.source, refresh });
      } else {
        el.textContent = badgeText(def.label);
      }
      return el;
    },
    Progress(def) {
      const wrap = document.createElement("div");
      wrap.className = "a2-progress";
      const label = badgeText(def.label);
      const text = document.createElement("span");
      text.className = "a2-progress-label";
      text.textContent = label;
      const bar = document.createElement("progress");
      bar.setAttribute("aria-label", label);
      bar.setAttribute("max", "100");
      const display = document.createElement("span");
      display.className = "a2-progress-value";
      const refresh = value => {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100) {
          bar.setAttribute("value", String(value));
          display.textContent = `${value}%`;
        } else {
          bar.removeAttribute("value");
          display.textContent = "In progress";
        }
      };
      const binding = getBinding(def.value);
      if (binding) {
        const update = () => refresh(readSourceValue(binding.source, binding.path));
        update();
        liveBindings.push({ source: binding.source, refresh: update });
      } else {
        refresh(def.value);
      }
      wrap.append(text, bar, display);
      return wrap;
    },
    Alert(def) {
      const el = document.createElement("div");
      const tone = alertTones.has(def.tone) ? def.tone : "info";
      el.className = "a2-alert a2-alert-" + tone;
      el.setAttribute("role", tone === "error" ? "alert" : "status");
      const binding = getBinding(def.text);
      if (binding) {
        const refresh = () => {
          const text = alertText(readSourceValue(binding.source, binding.path));
          if (el.textContent !== text) el.textContent = text;
        };
        refresh();
        liveBindings.push({ source: binding.source, refresh });
      } else {
        el.textContent = alertText(def.text);
      }
      return el;
    },
    DataTable(def, render, budget) {
      const captionText = typeof def.caption === "string" ? tableText(def.caption) : "";
      const caption = nonblankText(captionText) ? captionText : "";
      const emptyText = typeof def.emptyText === "string" ? tableText(def.emptyText) : "No results";
      const empty = (message) => {
        const wrap = document.createElement("div");
        wrap.className = "a2-datatable-empty";
        if (caption) {
          const title = document.createElement("p");
          title.className = "a2-datatable-empty-caption";
          title.textContent = caption;
          wrap.appendChild(title);
        }
        const text = document.createElement("p");
        text.textContent = message;
        wrap.appendChild(text);
        return wrap;
      };
      const binding = def.rows;
      const columns = def.columns;
      if (!caption || !binding || typeof binding !== "object" || Array.isArray(binding) ||
          !getBinding(binding) || !Array.isArray(columns) ||
          columns.length < 1 || columns.length > 12 ||
          !Array.from(columns).every(col => col && typeof col === "object" && !Array.isArray(col) &&
            validTableName(col.key) && validTableName(col.label) &&
            (col.align === undefined || ["start", "center", "end"].includes(col.align))) ||
          new Set(columns.map(col => col.key)).size !== columns.length) {
        return empty(emptyText);
      }
      const rowsBinding = getBinding(binding);
      const rows = readSourceValue(rowsBinding.source, rowsBinding.path);
      if (!Array.isArray(rows) || !rows.length) return empty(emptyText);

      // Count headers as well as data cells, across attached and detached trees.
      const count = Math.min(rows.length, 100, Math.floor(budget.cells / columns.length) - 1);
      if (count < Math.min(rows.length, 100) || rows.length > 100) budget.limited = true;
      if (count <= 0) return empty("Results omitted because rendering limits were reached.");
      budget.cells -= (count + 1) * columns.length;

      const wrap = document.createElement("div");
      wrap.className = "a2-datatable-scroll";
      wrap.setAttribute("role", "region");
      wrap.setAttribute("aria-label", caption);
      wrap.setAttribute("tabindex", "0");
      const table = document.createElement("table");
      table.className = "a2-datatable";
      const title = document.createElement("caption");
      title.textContent = caption;
      const head = document.createElement("thead");
      const headerRow = document.createElement("tr");
      for (const col of columns) {
        const th = document.createElement("th");
        th.setAttribute("scope", "col");
        th.className = "a2-datatable-align-" + (col.align || "start");
        th.textContent = tableText(col.label);
        headerRow.appendChild(th);
      }
      head.appendChild(headerRow);
      const body = document.createElement("tbody");
      for (let i = 0; i < count; i++) {
        const tr = document.createElement("tr");
        const row = rows[i];
        for (const col of columns) {
          const td = document.createElement("td");
          td.className = "a2-datatable-align-" + (col.align || "start");
          const value = row && typeof row === "object" && !Array.isArray(row) && Object.hasOwn(row, col.key)
            ? row[col.key] : undefined;
          td.textContent = typeof value === "string" ? tableText(value)
            : typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
              ? String(value) : "—";
          tr.appendChild(td);
        }
        body.appendChild(tr);
      }
      table.append(title, head, body);
      wrap.appendChild(table);
      return wrap;
    },
    Button(def, render) {
      const el = document.createElement("button");
      el.className = "a2-button";
      const variant = typeof def.variant === "string" ? def.variant : "default";
      if (variant !== "default") el.className += " a2-button-" + variant;
      // v1.0: Button uses "child" (ID ref to Text/Icon). Legacy: "label" (string).
      if (def.child != null && typeof def.child === "string") {
        if (typeof render === "function") render(def.child, el);
      } else {
        el.textContent = renderDynamic(def.label);
      }
      const renderedGeneration = generation;
      const eventAction = def.action && def.action.event;
      const localAction = def.action && def.action.local;
      const functionAction = def.action && def.action.functionCall;
      const hasChecks = Array.isArray(def["@checks"]);
      // @accessibility
      applyAccessibility(el, def);
      // When @checks are present, wrap button + error element in a container
      const checkErrorEl = hasChecks ? createCheckErrorElement(def) : null;
      el.addEventListener("click", () => {
        if (renderedGeneration !== generation) return;
        // Evaluate @checks before dispatching action; block if any fail
        if (hasChecks) {
          const result = evaluateChecks(def);
          if (!result.valid) {
            // Show error messages so the user knows why the action was blocked
            if (checkErrorEl) updateCheckErrors(def, checkErrorEl);
            return; // checks failed, do not fire action
          }
          // Checks passed — clear any previous error messages
          if (checkErrorEl) {
            checkErrorEl.style.display = "none";
            checkErrorEl.textContent = "";
          }
        }
        if (localAction) {
          if (surfaceRoot && applyLocalAction(localAction)) {
            if (typeof options.onLocalChange === "function") options.onLocalChange({ action: localAction, state });
            else renderTree(surfaceRoot);
          }
          return;
        }
        if (functionAction) {
          evaluateFunctionCall(functionAction);
          return;
        }
        if (eventAction) fireAction(def);
      });
      if (checkErrorEl) {
        const container = document.createElement("div");
        container.className = "a2-button-wrap";
        container.appendChild(el);
        container.appendChild(checkErrorEl);
        return container;
      }
      return el;
    },
    TextField(def) {
      const wrap = document.createElement("div");
      wrap.className = "a2-field";
      const label = document.createElement("label");
      const variant = typeof def.variant === "string" ? def.variant : "shortText";
      let input;
      if (variant === "longText") {
        input = document.createElement("textarea");
      } else {
        input = document.createElement("input");
        input.type = variant === "number" ? "number" : variant === "obscured" ? "password" : "text";
      }
      input.id = "a2tf-" + def.id;
      input.name = input.id;
      label.htmlFor = input.id;
      const labelText = renderDynamic(def.label);
      label.textContent = labelText;
      if (!labelText) input.setAttribute("aria-label", def.id);
      if (def.placeholder != null) {
        const ph = renderDynamic(def.placeholder);
        if (ph) input.setAttribute("placeholder", ph);
      }
      const binding = getBinding(def.value);
      // @checks error display element (created before input listener so it's in scope)
      const checkErrorEl = Array.isArray(def["@checks"]) ? createCheckErrorElement(def) : null;
      if (binding) {
        const cur = readSourceValue(binding.source, binding.path);
        input.value = cur == null ? "" : String(cur);
        // Inputs bound to server state retain their established renderer-local edit semantics;
        // local-source bindings write only to client-only state.
        input.addEventListener("input", () => {
          const model = binding.source === "@local" ? state.localModel : state.dataModel;
          if (!canSetPointer(model, binding.path)) return;
          pointerSet(model, binding.path, input.value);
          // Evaluate @checks on input if present
          if (checkErrorEl) updateCheckErrors(def, checkErrorEl);
        });
      }
      // @accessibility
      applyAccessibility(input, def);
      wrap.append(label, input);
      if (checkErrorEl) wrap.appendChild(checkErrorEl);
      return wrap;
    },
    CheckBox(def) {
      const wrap = document.createElement("div");
      wrap.className = "a2-check";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.id = "a2cb-" + def.id;
      input.name = input.id;
      const label = document.createElement("label");
      label.htmlFor = input.id;
      const labelText = renderDynamic(def.label);
      label.textContent = labelText;
      if (!labelText) input.setAttribute("aria-label", def.id);
      // v1.0: uses "value" (DynamicBoolean). Legacy: "checked".
      const valueDef = def.value != null ? def.value : def.checked;
      const binding = getBinding(valueDef);
      if (binding) {
        const cur = readSourceValue(binding.source, binding.path);
        input.checked = cur === true;
        input.addEventListener("change", () => {
          const model = binding.source === "@local" ? state.localModel : state.dataModel;
          if (!canSetPointer(model, binding.path)) return;
          pointerSet(model, binding.path, input.checked);
        });
      } else {
        input.checked = valueDef === true;
      }
      wrap.append(input, label);
      return wrap;
    },
    Card(def, render) {
      const el = document.createElement("div");
      el.className = "a2-card-box" + (def.role === "slide" ? " a2-slide" : "");
      if (def.title != null) {
        const t = document.createElement("p");
        t.className = "a2-card-title";
        t.textContent = renderDynamic(def.title);
        el.appendChild(t);
      }
      if (def.subtitle != null) {
        const s = document.createElement("p");
        s.className = "a2-card-sub";
        s.textContent = renderDynamic(def.subtitle);
        el.appendChild(s);
      }
      // v1.0: Card uses "child" (single ID). Legacy: "children" (array).
      if (def.child != null && typeof def.child === "string") {
        if (typeof render === "function") render(def.child, el);
      } else {
        for (const kid of boundedChildren(def)) render(kid, el);
      }
      return el;
    },
    // Plan 4.7 franky catalog: tool invocation card.
    ToolCall(def) {
      const el = document.createElement("div");
      const status = typeof def.status === "string" ? def.status : "done";
      el.className = "a2-toolcall a2-toolcall-" + status;
      const head = document.createElement("div");
      head.className = "a2-toolcall-head";
      const badge = document.createElement("span");
      badge.className = "a2-toolcall-badge";
      badge.textContent = status === "running" ? "running" : status === "error" ? "error" : "done";
      const name = document.createElement("span");
      name.className = "a2-toolcall-name";
      name.textContent = renderDynamic(def.name);
      head.append(badge, name);
      el.appendChild(head);
      if (def.args != null) {
        const args = document.createElement("pre");
        args.className = "a2-code a2-toolcall-args";
        args.textContent = renderDynamic(def.args);
        el.appendChild(args);
      }
      if (def.result != null) {
        const result = document.createElement("pre");
        result.className = "a2-code a2-toolcall-result";
        result.textContent = renderDynamic(def.result);
        el.appendChild(result);
      }
      return el;
    },
    // Plan 4.7 franky catalog: monospace code block.
    CodeBlock(def) {
      const el = document.createElement("pre");
      el.className = "a2-code";
      if (def.lang != null) el.dataset.lang = renderDynamic(def.lang);
      el.textContent = renderDynamic(def.code);
      return el;
    },
    // Plan 4.7 franky catalog: unified-diff view.
    Diff(def) {
      const wrap = document.createElement("div");
      wrap.className = "a2-diff";
      if (def.path != null) {
        const p = document.createElement("div");
        p.className = "a2-diff-path";
        p.textContent = renderDynamic(def.path);
        wrap.appendChild(p);
      }
      const table = document.createElement("table");
      table.className = "a2-diff-table";
      const tbody = document.createElement("tbody");
      for (const line of renderDynamic(def.diff).split("\n")) {
        if (line.startsWith("--- ") || line.startsWith("+++ ")) continue;
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        if (line.startsWith("@@")) {
          tr.className = "a2-diff-info";
          td.textContent = line;
        } else if (line.startsWith("+")) {
          tr.className = "a2-diff-ins";
          td.textContent = line;
        } else if (line.startsWith("-")) {
          tr.className = "a2-diff-del";
          td.textContent = line;
        } else {
          tr.className = "a2-diff-ctx";
          td.textContent = line;
        }
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      return wrap;
    },
    // Plan 7.2: text bound to a data path, grown by appendDataModel
    // deltas (append semantics).
    StreamingText(def) {
      const el = document.createElement("p");
      el.className = "a2-text a2-streaming";
      el.textContent = renderDynamic({ "@path": def.path });
      return el;
    },
    // Plan 4.7 franky catalog: collapsible reasoning block.
    ThinkingBlock(def) {
      const det = document.createElement("details");
      det.className = "a2-thinking";
      det.open = def.collapsed === false;
      const sum = document.createElement("summary");
      sum.textContent = "Thinking";
      const body = document.createElement("div");
      body.className = "a2-thinking-body";
      body.textContent = renderDynamic(def.text);
      det.append(sum, body);
      return det;
    },
    // --- v1.0 catalog components ---
    Image(def) {
      const el = document.createElement("img");
      el.className = "a2-image";
      const variant = typeof def.variant === "string" ? def.variant : "mediumFeature";
      el.className += " a2-image-" + variant;
      el.src = safeUrl(renderDynamic(def.url));
      if (def.description != null) el.alt = renderDynamic(def.description);
      const fitMap = { contain: "contain", cover: "cover", fill: "fill", none: "none", scaleDown: "scale-down" };
      const fit = typeof def.fit === "string" ? def.fit : "fill";
      if (fitMap[fit] && variant !== "header") el.style.objectFit = fitMap[fit];
      return el;
    },
    Icon(def) {
      const el = document.createElement("span");
      el.className = "a2-icon";
      el.setAttribute("aria-hidden", "true");
      if (def.name != null) {
        if (typeof def.name === "string") {
          el.textContent = iconGlyphs[def.name] || "\u25C6";
        } else if (typeof def.name === "object" && def.name.svgPath != null) {
          // svgPath: render inline SVG with the given path data.
          el.textContent = "◆"; // fallback glyph for custom SVG paths
        } else {
          const resolved = renderDynamic(def.name); el.textContent = iconGlyphs[resolved] || "\u25C6";
        }
      }
      return el;
    },
    Video(def) {
      const el = document.createElement("video");
      el.className = "a2-video";
      el.controls = true;
      el.src = safeUrl(renderDynamic(def.url));
      if (def.posterUrl != null) el.poster = safeUrl(renderDynamic(def.posterUrl));
      return el;
    },
    AudioPlayer(def) {
      const wrap = document.createElement("div");
      wrap.className = "a2-audio";
      const el = document.createElement("audio");
      el.controls = true;
      el.src = safeUrl(renderDynamic(def.url));
      if (def.description != null) el.setAttribute("aria-label", renderDynamic(def.description));
      wrap.appendChild(el);
      return wrap;
    },
    List(def, render) {
      const el = document.createElement("ul");
      el.className = "a2-list";
      const direction = typeof def.direction === "string" ? def.direction : "vertical";
      if (direction === "horizontal") el.className += " a2-list-horizontal";
      const alignMap = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" };
      if (def.align && alignMap[def.align]) el.style.alignItems = alignMap[def.align];
      for (const kid of boundedChildren(def)) {
        const li = document.createElement("li");
        li.className = "a2-list-item";
        render(kid, li);
        el.appendChild(li);
      }
      return el;
    },
    Divider(def) {
      const axis = typeof def.axis === "string" ? def.axis : "horizontal";
      if (axis === "vertical") {
        const el = document.createElement("div");
        el.className = "a2-divider a2-divider-vertical";
        return el;
      }
      const el = document.createElement("hr");
      el.className = "a2-divider";
      return el;
    },
    Tabs(def, render) {
      const wrap = document.createElement("div");
      wrap.className = "a2-tabs";
      const tabBar = document.createElement("div");
      tabBar.className = "a2-tab-bar";
      tabBar.setAttribute("role", "tablist");
      const panels = document.createElement("div");
      panels.className = "a2-tab-panels";
      const tabs = Array.isArray(def.tabs) ? def.tabs : [];
      tabs.forEach((tab, idx) => {
        const btn = document.createElement("button");
        btn.className = "a2-tab" + (idx === 0 ? " a2-tab-active" : "");
        btn.type = "button";
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-selected", idx === 0 ? "true" : "false");
        btn.textContent = typeof tab.label === "string" ? tab.label : "";
        btn.addEventListener("click", () => {
          // Toggle active tab and panel visibility.
          tabBar.querySelectorAll(".a2-tab").forEach(b => { b.classList.remove("a2-tab-active"); b.setAttribute("aria-selected", "false"); });
          btn.classList.add("a2-tab-active");
          btn.setAttribute("aria-selected", "true");
          panels.querySelectorAll(".a2-tab-panel").forEach(p => p.hidden = true);
          const panel = panels.children[idx];
          if (panel) panel.hidden = false;
        });
        tabBar.appendChild(btn);
        const panel = document.createElement("div");
        panel.className = "a2-tab-panel";
        panel.setAttribute("role", "tabpanel");
        panel.hidden = idx !== 0;
        if (typeof tab.child === "string" && typeof render === "function") render(tab.child, panel);
        panels.appendChild(panel);
      });
      wrap.append(tabBar, panels);
      return wrap;
    },
    Modal(def, render) {
      const wrap = document.createElement("div");
      wrap.className = "a2-modal-wrap";
      const triggerEl = document.createElement("div");
      triggerEl.className = "a2-modal-trigger";
      if (typeof def.trigger === "string" && typeof render === "function") render(def.trigger, triggerEl);
      const overlay = document.createElement("div");
      overlay.className = "a2-modal-overlay";
      overlay.hidden = true;
      const content = document.createElement("div");
      content.className = "a2-modal-content";
      content.setAttribute("role", "dialog");
      content.setAttribute("aria-modal", "true");
      if (typeof def.content === "string" && typeof render === "function") render(def.content, content);
      const closeBtn = document.createElement("button");
      closeBtn.className = "a2-modal-close";
      closeBtn.type = "button";
      closeBtn.textContent = "✕";
      closeBtn.setAttribute("aria-label", "Close");
      const close = () => { overlay.hidden = true; };
      closeBtn.addEventListener("click", close);
      overlay.addEventListener("click", e => { if (e.target === overlay) close(); });
      triggerEl.addEventListener("click", () => { overlay.hidden = false; });
      overlay.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
      content.appendChild(closeBtn);
      overlay.appendChild(content);
      wrap.append(triggerEl, overlay);
      return wrap;
    },
    ChoicePicker(def) {
      const wrap = document.createElement("div");
      wrap.className = "a2-choice";
      if (def.label != null) {
        const label = document.createElement("p");
        label.className = "a2-choice-label";
        label.textContent = renderDynamic(def.label);
        wrap.appendChild(label);
      }
      const variant = typeof def.variant === "string" ? def.variant : "multipleSelection";
      const displayStyle = typeof def.displayStyle === "string" ? def.displayStyle : "checkbox";
      const options = Array.isArray(def.options) ? def.options : [];
      const valueBinding = getBinding(def.value);
      let currentValues = [];
      if (valueBinding) {
        const raw = readSourceValue(valueBinding.source, valueBinding.path);
        currentValues = Array.isArray(raw) ? raw : [];
      } else if (Array.isArray(def.value)) {
        currentValues = def.value;
      }
      const isMulti = variant === "multipleSelection";
      const group = document.createElement("div");
      group.className = "a2-choice-group" + (displayStyle === "chips" ? " a2-choice-chips" : "");
      if (typeof def.filterable === "boolean" && def.filterable) {
        const search = document.createElement("input");
        search.type = "text";
        search.className = "a2-choice-search";
        search.placeholder = "Filter...";
        search.addEventListener("input", () => {
          const filter = search.value.toLowerCase();
          group.querySelectorAll(".a2-choice-item").forEach((item, i) => {
            const opt = options[i] || {};
            const text = String(opt.label || opt.value || "").toLowerCase();
            item.hidden = !text.includes(filter);
          });
        });
        wrap.appendChild(search);
      }
      options.forEach((opt, i) => {
        const item = document.createElement("label");
        item.className = "a2-choice-item";
        const input = document.createElement("input");
        input.type = isMulti ? "checkbox" : "radio";
        input.name = "a2cp-" + def.id;
        input.value = String(opt.value);
        input.checked = currentValues.includes(opt.value);
        input.addEventListener("change", () => {
          if (valueBinding) {
            const model = valueBinding.source === "@local" ? state.localModel : state.dataModel;
            if (isMulti) {
              const existing = Array.isArray(pointerGet(model, valueBinding.path)) ? pointerGet(model, valueBinding.path) : [];
              const next = input.checked
                ? [...new Set([...existing, opt.value])]
                : existing.filter(v => v !== opt.value);
              if (canSetPointer(model, valueBinding.path)) pointerSet(model, valueBinding.path, next);
            } else {
              if (canSetPointer(model, valueBinding.path)) pointerSet(model, valueBinding.path, [opt.value]);
            }
          }
          if (!isMulti) {
            group.querySelectorAll("input").forEach(inp => { if (inp !== input) inp.checked = false; });
          }
        });
        const span = document.createElement("span");
        span.textContent = String(opt.label != null ? opt.label : opt.value);
        item.append(input, span);
        group.appendChild(item);
      });
      wrap.appendChild(group);
      return wrap;
    },
    Slider(def) {
      const wrap = document.createElement("div");
      wrap.className = "a2-slider";
      if (def.label != null) {
        const label = document.createElement("label");
        label.className = "a2-slider-label";
        label.textContent = renderDynamic(def.label);
        wrap.appendChild(label);
      }
      const input = document.createElement("input");
      input.type = "range";
      input.className = "a2-slider-input";
      input.id = "a2sl-" + def.id;
      const min = typeof def.min === "number" ? def.min : 0;
      const max = typeof def.max === "number" ? def.max : 100;
      input.min = String(min);
      input.max = String(max);
      if (typeof def.steps === "number" && def.steps > 0) input.step = String((max - min) / def.steps);
      const valueBinding = getBinding(def.value);
      if (valueBinding) {
        const cur = readSourceValue(valueBinding.source, valueBinding.path);
        input.value = String(typeof cur === "number" ? cur : min);
        input.addEventListener("input", () => {
          const model = valueBinding.source === "@local" ? state.localModel : state.dataModel;
          if (canSetPointer(model, valueBinding.path)) pointerSet(model, valueBinding.path, Number(input.value));
        });
      } else if (typeof def.value === "number") {
        input.value = String(def.value);
      }
      wrap.appendChild(input);
      return wrap;
    },
    DateTimeInput(def) {
      const wrap = document.createElement("div");
      wrap.className = "a2-datetime";
      if (def.label != null) {
        const label = document.createElement("label");
        label.className = "a2-datetime-label";
        label.textContent = renderDynamic(def.label);
        label.htmlFor = "a2dt-" + def.id;
        wrap.appendChild(label);
      }
      const input = document.createElement("input");
      input.id = "a2dt-" + def.id;
      const enableDate = def.enableDate !== false;
      const enableTime = def.enableTime === true;
      if (enableDate && enableTime) input.type = "datetime-local";
      else if (enableTime) input.type = "time";
      else input.type = "date";
      input.className = "a2-datetime-input";
      const binding = getBinding(def.value);
      if (binding) {
        const cur = readSourceValue(binding.source, binding.path);
        input.value = cur == null ? "" : String(cur);
        if (def.min != null) input.min = String(def.min);
        if (def.max != null) input.max = String(def.max);
        input.addEventListener("input", () => {
          const model = binding.source === "@local" ? state.localModel : state.dataModel;
          if (canSetPointer(model, binding.path)) pointerSet(model, binding.path, input.value);
        });
      }
      wrap.appendChild(input);
      return wrap;
    },
  };
  function renderTree(surfaceEl) {
    surfaceRoot = surfaceEl;
    generation++;
    renderedPaths.clear();
    liveBindings.length = 0;
    if (typeof surfaceEl.replaceChildren === "function") surfaceEl.replaceChildren();
    else if (Array.isArray(surfaceEl.children)) surfaceEl.children.length = 0;
    else surfaceEl.textContent = "";
    const components = state.components.slice(0, 512);
    const byId = new Map(components.map(c => [c.id, c]));
    const active = new Set();
    let remaining = 2048;
    let limited = components.length < state.components.length;
    const tableBudget = { cells: 5000, limited: false };
    const renderInto = (id, parent) => {
      const def = byId.get(id);
      if (!def) return; // dangling reference (id not in this surface)
      if (remaining === 0 || active.size >= 32 || active.has(id)) {
        limited = true;
        return;
      }
      remaining--;
      if (!resolveVisible(def.visible)) return;
      if (def.children?.length > 512) limited = true;
      if (!Object.hasOwn(renderers, def.component)) {
        const w = document.createElement("div");
        w.className = "a2-text";
        w.textContent = `[unsupported component: ${def.component}]`;
        parent.appendChild(w);
        return;
      }
      active.add(id);
      parent.appendChild(renderers[def.component](def, renderInto, tableBudget));
      active.delete(id);
    };
    const attached = new Set();
    // Iterative reachability keeps detached host components separate
    // without recursing through an untrusted snapshot.
    const markAttached = id => {
      const pending = [id];
      while (pending.length) {
        const next = pending.pop();
        if (attached.has(next)) continue;
        attached.add(next);
        const def = byId.get(next);
        if (!def) continue;
        for (const k of boundedChildren(def)) pending.push(k);
        if (def.child) pending.push(def.child);
      }
    };
    if (byId.has("root")) {
      markAttached("root");
      renderInto("root", surfaceEl);
    }
    // Render detached trees from their roots, not every component in them.
    // A detached permission card, for example, already renders its buttons.
    const referenced = new Set();
    for (const c of components) {
      if (attached.has(c.id)) continue;
      for (const id of boundedChildren(c)) referenced.add(id);
      if (c.child) referenced.add(c.child);
    }
    // Detached host components get their own budget so a large model tree
    // cannot consume the budget needed to display permission controls.
    remaining = 2048;
    for (const c of components) {
      if (!attached.has(c.id) && !referenced.has(c.id)) {
        markAttached(c.id);
        renderInto(c.id, surfaceEl);
      }
    }
    // A malformed cyclic snapshot has no graph root. Keep the renderer's
    // existing cycle guard and render any remaining disconnected group once.
    for (const c of components) {
      if (!attached.has(c.id)) {
        markAttached(c.id);
        renderInto(c.id, surfaceEl);
      }
    }
    if (limited || tableBudget.limited) {
      const notice = document.createElement("p");
      notice.className = "a2-text";
      notice.textContent = "Some UI was omitted because it exceeded rendering limits.";
      surfaceEl.appendChild(notice);
    }
  }

  const isRecord = value => isObject(value) && !Array.isArray(value);

  // A merge touches a binding if it writes that path, replaces an ancestor,
  // or merges into the bound object itself. Sibling changes don't count.
  function mergeTouches(model, patch, parts) {
    for (const key of parts) {
      if (!Object.hasOwn(patch, key)) return false;
      patch = patch[key];
      model = isObject(model) && Object.hasOwn(model, key) ? model[key] : undefined;
      if (!isRecord(patch) || !isRecord(model)) return true;
    }
    return true;
  }

  // Keep the existing render path for general binding changes. When only
  // live components depend on the update, patch them without detaching controls.
  function applyDataChange(touches, mutate) {
    const inPlace = liveBindings.length > 0 &&
      !Array.from(renderedPaths.values()).some(binding => binding.source === "@path" && touches(binding.parts));
    mutate();
    if (inPlace) for (const binding of liveBindings) binding.refresh();
    return inPlace;
  }

  function updateDataModel(data) {
    const patch = data || {};
    return applyDataChange(parts => mergeTouches(state.dataModel, patch, parts), () => {
      if (!isObject(state.dataModel)) state.dataModel = {};
      deepMerge(state.dataModel, patch);
    });
  }

  function updateLocalModel(data) {
    const patch = data || {};
    const localPatch = isObject(patch.local) && !Array.isArray(patch.local) ? patch.local : patch;
    deepMerge(state.localModel, { local: localPatch });
    return false;
  }

  function appendLocalModel(path, delta) {
    if (!isObject(state.localModel) || typeof path !== "string" || !path.startsWith("/local/") || !tokens(path)) return false;
    const cur = pointerGet(state.localModel, path);
    pointerSet(state.localModel, path, (cur == null ? "" : String(cur)) + delta);
    return false;
  }

  function appendDataModel(path, delta) {
    const appended = path === "/" ? null : tokens(path);
    return applyDataChange(parts => !appended ||
      (parts.length <= appended.length ? parts.every((key, i) => key === appended[i]) :
        appended.every((key, i) => key === parts[i])), () => {
      if (!isObject(state.dataModel)) state.dataModel = {};
      const cur = pointerGet(state.dataModel, path);
      pointerSet(state.dataModel, path, (cur == null ? "" : String(cur)) + delta);
    });
  }

  return { pointerGet, pointerSet, resolveDynamic, resolveContext, renderTree, deepMerge, updateDataModel, updateLocalModel, appendDataModel, appendLocalModel };
};

// Export the production factory for CommonJS-based renderer tests. Browser hosts
// continue to use the global above and require no module loader.
if (typeof module !== "undefined" && module.exports) module.exports = window.createA2uiRenderer;
