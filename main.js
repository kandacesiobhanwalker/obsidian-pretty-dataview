const { Plugin, MarkdownRenderChild, editorInfoField } = require('obsidian');
const { ViewPlugin } = require('@codemirror/view');

// Only direct property references are intercepted. Formulas retain Dataview's rendering.
function propertyFromQuery(text, prefix = '=') {
  text = text.trim();
  if (!text.startsWith(prefix)) return null;
  const match = /^this(?:\.([\p{L}\p{N}_-]+)|\["([^"\n]+)"\]|\['([^'\n]+)'\])$/u.exec(text.slice(prefix.length).trim());
  return match ? match[1] || match[2] || match[3] : null;
}
function color(value, background = false) {
  if (['red','orange','yellow','green','cyan','blue','purple','pink'].includes(value))
    return background ? `rgba(var(--color-${value}-rgb), 0.15)` : `rgb(var(--color-${value}-rgb))`;
  if (value === 'accent') return background ? 'hsla(var(--interactive-accent-hsl), 0.15)' : 'var(--text-accent)';
  if (value && typeof value === 'object' && ['h','s','l'].every(k => Number.isFinite(value[k])))
    return `hsl(${value.h}, ${value.s}%, ${value.l}%)`;
  return null;
}
class PillChild extends MarkdownRenderChild {
  constructor(el, plugin, path, key) { super(el); Object.assign(this, { plugin, path, key }); }
  onload() {
    const refresh = () => this.plugin.render(this.containerEl, this.path, this.key);
    this.registerEvent(this.plugin.app.metadataCache.on('changed', file => { if (file.path === this.path) refresh(); }));
    this.registerEvent(this.plugin.app.vault.on('rename', (file, old) => { if (old === this.path) { this.path = file.path; refresh(); } }));
    this.plugin.readers.add(refresh);
    this.register(() => this.plugin.readers.delete(refresh));
    refresh();
  }
}
module.exports = class DataviewPills extends Plugin {
  onload() {
    this.readers = new Set();
    this.live = new Set();
    this.registerMarkdownPostProcessor((el, ctx) => {
      for (const code of el.querySelectorAll('code')) {
        if (code.closest('pre')) continue;
        const key = propertyFromQuery(code.textContent, this.prefix());
        if (!key || !this.values(ctx.sourcePath, key)) continue;
        const span = code.ownerDocument.createElement('span');
        code.replaceWith(span);
        ctx.addChild(new PillChild(span, this, ctx.sourcePath, key));
      }
    }, -100);
    const plugin = this;
    this.registerEditorExtension(ViewPlugin.fromClass(class {
      constructor(view) {
        this.view = view;
        this.observer = new MutationObserver(() => this.schedule());
        this.observer.observe(view.dom, { childList: true, subtree: true });
        plugin.live.add(this);
        this.schedule();
      }
      update() { this.schedule(); }
      schedule() {
        if (this.frame != null) return;
        this.frame = requestAnimationFrame(() => { this.frame = null; this.scan(); });
      }
      scan() {
        const info = this.view.state.field(editorInfoField, false);
        const path = info?.file?.path;
        if (!path) return;
        for (const el of this.view.dom.querySelectorAll('.dataview-inline')) {
          let pos;
          try { pos = this.view.posAtDOM(el); } catch (_) { continue; }
          const line = this.view.state.doc.lineAt(pos);
          // A widget maps to its own source range, including when several queries share a line.
          const candidates = [...line.text.matchAll(/(`+)([^`\n]+)\1/g)];
          const match = candidates.find(m => pos >= line.from + m.index && pos <= line.from + m.index + m[0].length);
          if (!match) continue;
          const key = propertyFromQuery(match[2], plugin.prefix());
          if (key && plugin.values(path, key)) plugin.render(el, path, key);
        }
      }
      destroy() { this.observer.disconnect(); if (this.frame != null) cancelAnimationFrame(this.frame); plugin.live.delete(this); }
    }));
    // Pretty Properties saves settings when a colour changes. Watch that file too.
    this.registerEvent(this.app.vault.on('raw', path => {
      if (path === `${this.app.vault.configDir}/plugins/pretty-properties/data.json`) {
        if (this.refreshTimer) clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => this.refresh(), 100);
      }
    }));
    this.registerEvent(this.app.metadataCache.on('changed', () => { for (const live of this.live) live.schedule(); }));
    this.addCommand({ id: 'refresh', name: 'Refresh inline property pills', callback: () => this.refresh() });
    this.register(() => { if (this.refreshTimer) clearTimeout(this.refreshTimer); });
    this.registerEvent(this.app.workspace.on('css-change', () => this.refresh()));
  }
  prefix() { return this.app.plugins.getPlugin('dataview')?.settings?.inlineQueryPrefix || '='; }
  values(path, key) {
    const fm = this.app.metadataCache.getCache(path)?.frontmatter;
    if (!fm) return null;
    const actual = Object.keys(fm).find(k => k.toLowerCase() === key.toLowerCase());
    if (!actual) return null;
    const value = fm[actual];
    if (Array.isArray(value)) return { key: actual, values: value };
    // Obsidian can display a scalar as a list when its registered type is List.
    const type = this.app.metadataTypeManager?.getPropertyInfo(actual.toLowerCase())?.widget;
    if (type === 'multitext' || type === 'aliases' || type === 'tags') {
      return { key: actual, values: value == null || value === '' ? [] : [value] };
    }
    return null;
  }
  refresh() { for (const fn of this.readers) fn(); for (const live of this.live) live.schedule(); }
  render(el, path, key) {
    const data = this.values(path, key);
    const pp = this.app.plugins.getPlugin('pretty-properties')?.settings;
    const signature = JSON.stringify([data, pp?.enableColoredProperties, pp?.propertyColors]);
    if (el.dataset.dvpSignature === signature && el.classList.contains('dvp-pills') && el.childElementCount === (data?.values.length || 0)) return;
    el.replaceChildren();
    el.classList.add('dvp-pills');
    el.dataset.dvpSignature = signature;
    if (!data) return;
    const colors = pp?.enableColoredProperties ? pp.propertyColors?.[data.key] : null;
    for (const value of data.values) {
      const pill = el.ownerDocument.createElement('span');
      pill.className = 'dvp-pill';
      pill.textContent = String(value);
      pill.dataset.propertyKey = data.key;
      pill.dataset.propertyValue = String(value);
      const config = colors?.[String(value)];
      const bg = color(config?.pillColor, true);
      if (bg) {
        pill.style.setProperty('--dvp-bg', bg);
        let fg = color(config.pillColor);
        if (typeof config.pillColor === 'object') {
          const l = config.pillColor.l;
          const contrast = l < 30 ? 80 : l < 40 ? 90 : l < 50 ? 95 : l < 60 ? 5 : l < 70 ? 10 : l < 80 ? 20 : 30;
          fg = `hsl(${config.pillColor.h}, ${config.pillColor.s}%, ${contrast}%)`;
        }
        if (fg) pill.style.setProperty('--dvp-fg', fg);
      }
      if (config?.pillColor === 'none') pill.style.setProperty('--dvp-bg', 'transparent');
      const fg = color(config?.textColor);
      if (fg) pill.style.setProperty('--dvp-fg', fg);
      if (config?.textColor === 'none') pill.style.setProperty('--dvp-fg', 'var(--text-normal)');
      el.append(pill);
    }
  }
};
