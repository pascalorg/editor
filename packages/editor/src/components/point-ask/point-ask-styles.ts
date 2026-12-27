// The look of Point and ask: one stylesheet for the whole overlay, its tokens and moments taken
// from the chat prototype the owner approved (chat-prototype/pascal-builds.html). Every class is
// prefixed `pa-`; motion that follows the camera is set from script, the rest is declared here.
export const POINT_ASK_CSS = `
.pa-layer{--pa-accent:#a99bff;--pa-ok:#79e2b0;--pa-warm:#f6b866;--pa-bad:#ff8a80;--pa-tx:#edece9;--pa-tx2:#a7a7ae;--pa-tx3:#73747c;--pa-ink:#16171b;--pa-ease:cubic-bezier(.23,1,.32,1);
  position:fixed;inset:0;pointer-events:none;z-index:45;color:var(--pa-tx);font-size:13px;line-height:1.35;-webkit-font-smoothing:antialiased}
.pa-layer *{box-sizing:border-box}
:where(.pa-layer) button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
.pa-vignette{position:absolute;inset:0;pointer-events:none;opacity:0;transition:opacity 150ms var(--pa-ease);box-shadow:inset 0 0 90px 6px rgba(169,155,255,.16),inset 0 0 0 1.5px rgba(169,155,255,.26)}
.pa-vignette.on{opacity:1;transition-duration:180ms}
.pa-pill{position:absolute;left:50%;top:64px;transform:translateX(-50%);padding:6px 14px;border-radius:999px;background:rgba(19,20,24,.82);backdrop-filter:blur(14px) saturate(160%);-webkit-backdrop-filter:blur(14px) saturate(160%);box-shadow:inset 0 0 0 1px rgba(255,255,255,.09),0 10px 28px -12px rgba(0,0,0,.7);white-space:nowrap;font-weight:500;color:var(--pa-tx2)}
.pa-pill b{color:var(--pa-tx);font-weight:600}
.pa-fc{position:absolute;left:0;top:0;width:12px;height:12px;border:0 solid var(--pa-accent);opacity:0;transition:opacity 120ms ease;filter:drop-shadow(0 0 3px rgba(169,155,255,.6));will-change:transform}
.pa-fc.tl{border-width:2px 0 0 2px;border-top-left-radius:4px;margin:-3px 0 0 -3px}
.pa-fc.tr{border-width:2px 2px 0 0;border-top-right-radius:4px;margin:-3px 0 0 -9px}
.pa-fc.bl{border-width:0 0 2px 2px;border-bottom-left-radius:4px;margin:-9px 0 0 -3px}
.pa-fc.br{border-width:0 2px 2px 0;border-bottom-right-radius:4px;margin:-9px 0 0 -9px}
.pa-chipwrap{position:absolute;left:0;top:0;will-change:transform}
.pa-hlabel{padding:4px 10px;border-radius:12px;background:rgba(18,19,23,.9);box-shadow:inset 0 0 0 1px rgba(255,255,255,.1);font-weight:600;font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap;opacity:0;transform:translateY(4px);transition:opacity 120ms ease,transform 180ms var(--pa-ease)}
.pa-hlabel.show{opacity:1;transform:none}
.pa-hlabel.press{transform:scale(.97);transition-duration:120ms}
.pa-hlabel .sub{display:block;font-weight:500;font-size:11px;color:var(--pa-tx3)}
.pa-hlabel .sz{color:var(--pa-tx2);font-weight:500;margin-left:6px}
.pa-bwrap{position:absolute;left:0;top:0;pointer-events:auto;will-change:transform}
.pa-bub{position:relative;width:320px;padding:12px;border-radius:14px;background:rgba(32,33,39,.95);backdrop-filter:blur(18px) saturate(150%);-webkit-backdrop-filter:blur(18px) saturate(150%);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),inset 0 0 0 1px rgba(255,255,255,.06),0 18px 40px -16px rgba(0,0,0,.75)}
.pa-tail{position:absolute;left:0;top:0;width:12px;height:12px;border-radius:2px;background:rgba(32,33,39,.95)}
.pa-ctx{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:10px;cursor:grab;position:relative}
.pa-ctx:active{cursor:grabbing}
.pa-thumb-wrap{position:relative;margin-left:auto;width:42px;height:42px;flex:none}
.pa-thumb{width:42px;height:42px;border-radius:9px;object-fit:cover;display:block;background:#0f1013;box-shadow:inset 0 0 0 1px rgba(255,255,255,.1)}
.pa-thumb-mapbadge{position:absolute;right:2px;bottom:2px;display:inline-flex;gap:1.5px;padding:2px 3px;border-radius:999px;background:rgba(16,17,22,.86);box-shadow:0 0 0 1px rgba(255,255,255,.16)}
.pa-thumb-mapbadge i{width:3.5px;height:3.5px;border-radius:50%;display:block}
.pa-nopic{margin-left:auto;font-size:11px;color:var(--pa-tx3);font-weight:500}
.pa-tchip{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 6px 0 8px;border-radius:999px;background:rgba(169,155,255,.16);color:#d9d2ff;font-weight:600;font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap;max-width:210px}
.pa-tchip i{width:6px;height:6px;border-radius:50%;background:var(--pa-accent);flex:none}
.pa-tchip span{overflow:hidden;text-overflow:ellipsis}
.pa-tchip .tx{width:16px;height:16px;display:grid;place-items:center;border-radius:50%;color:#cfc7ff;flex:none}
.pa-tchip .tx:hover{background:rgba(255,255,255,.12)}
.pa-tchip .tx svg{width:10px;height:10px}
.pa-field{display:flex;align-items:center;gap:6px;padding:4px 4px 4px 12px;border-radius:999px;background:rgba(255,255,255,.06)}
.pa-field input{flex:1;min-width:0;height:30px;font:inherit;font-size:14px;color:var(--pa-tx);background:none;border:0;outline:0}
.pa-field input::placeholder{color:var(--pa-tx3)}
.pa-send{height:30px;min-width:30px;border-radius:999px;background:#edece9;color:var(--pa-ink);display:grid;place-items:center;transition:transform 120ms var(--pa-ease),opacity 160ms ease}
.pa-send:active{transform:scale(.97)}
.pa-send:disabled{opacity:.4;cursor:default}
.pa-send svg{width:15px;height:15px}
.pa-send.queue{padding:0 12px;font-weight:600;font-size:13px}
.pa-dict{width:30px;height:30px;border-radius:50%;color:var(--pa-tx2);display:grid;place-items:center;transition:transform 120ms var(--pa-ease),color 160ms ease,background 160ms ease}
.pa-dict:hover{color:var(--pa-tx);background:rgba(255,255,255,.08)}
.pa-dict:active{transform:scale(.97)}
.pa-dict.on{color:var(--pa-ink);background:var(--pa-accent)}
.pa-dict svg{width:16px;height:16px}
.pa-sugs{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.pa-btn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;border-radius:999px;background:rgba(255,255,255,.08);color:var(--pa-tx);font-weight:500;font-size:12.5px;white-space:nowrap;transition:transform 120ms var(--pa-ease),background 160ms ease}
.pa-btn:hover{background:rgba(255,255,255,.13)}
.pa-btn:active{transform:scale(.97)}
.pa-btn.primary{background:#edece9;color:var(--pa-ink)}
.pa-btn.primary:hover{background:#fff}
.pa-btn.ghost{background:transparent;box-shadow:inset 0 0 0 1px rgba(255,255,255,.14)}
.pa-err{margin:8px 2px 0;font-size:12px;color:var(--pa-warm);display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.pa-pin{position:absolute;left:0;top:0;width:32px;height:32px;margin:-38px 0 0 -16px;pointer-events:auto;cursor:pointer;display:grid;place-items:center;will-change:transform}
.pa-pin::after{content:"";position:absolute;left:50%;top:35px;width:5px;height:5px;margin-left:-2.5px;border-radius:50%;background:var(--pa-accent);box-shadow:0 0 0 1.5px var(--pa-ink);opacity:.9;transition:background 180ms ease,transform 180ms var(--pa-ease)}
.pa-pin[role="button"]:hover .pa-pdisc,.pa-pin[role="button"]:focus-visible .pa-pdisc{transform:scale(1.08);box-shadow:inset 0 0 0 2px var(--pa-accent),0 0 0 4px rgba(169,155,255,.16),0 8px 20px -6px rgba(0,0,0,.78)}
.pa-pin[role="button"]:focus-visible{outline:2px solid var(--pa-accent);outline-offset:2px;border-radius:999px}
.pa-pin-preview{display:none;pointer-events:none;position:absolute;left:36px;bottom:24px;width:max-content;max-width:min(var(--pa-preview-max-w,220px),70vw);padding:7px 10px;border:1px solid rgba(169,155,255,.25);border-radius:10px;background:var(--pa-ink);color:var(--pa-tx);box-shadow:0 6px 20px -8px #0009;font:500 12px/1.4 system-ui;overflow:hidden;overflow-wrap:anywhere;-webkit-line-clamp:3;-webkit-box-orient:vertical}
.pa-pin:is(:hover,:focus-visible){z-index:1}
.pa-pin:is(:hover,:focus-visible) .pa-pin-preview{display:-webkit-box}
.pa-pin[data-preview-below] .pa-pin-preview{top:32px;bottom:auto}
.pa-pin[data-preview-left] .pa-pin-preview{left:auto;right:36px}
.pa-pin-summary:not(:empty){display:block;font-size:10px;font-weight:600;line-height:1.6;color:var(--pa-accent);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pa-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.pa-pin-link{position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;pointer-events:none}
.pa-pin-link line{stroke:var(--pa-accent);stroke-width:1;opacity:.5}
.pa-pin-link circle{fill:var(--pa-accent);stroke:var(--pa-ink);stroke-width:1}
.pa-footprint{position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none}
.pa-footprint polygon{fill:rgba(169,155,255,.10);stroke:var(--pa-accent);stroke-width:1.5;stroke-dasharray:6 4;stroke-linecap:round;stroke-linejoin:round}
.pa-pdisc{width:28px;height:28px;border-radius:50% 50% 50% 4px;background:rgba(20,21,26,.94);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);box-shadow:inset 0 0 0 1.5px rgba(169,155,255,.92),0 8px 18px -6px rgba(0,0,0,.72);display:grid;place-items:center;transition:box-shadow 220ms ease,transform 180ms var(--pa-ease)}
.pa-pdisc svg{width:15px;height:15px;overflow:visible}
.pa-cm{fill:none;stroke:var(--pa-tx);stroke-width:1.85;stroke-linecap:round;opacity:0;transition:opacity 160ms ease}
.pa-pin[data-comment-glyph="lines"] .pa-cm{opacity:1}
.pa-pin[data-comment-glyph="lines"] .pa-pq,.pa-pin[data-comment-glyph="lines"] .pa-sg{opacity:0}
.pa-pq,.pa-pa{fill:none;stroke:#a99bff;stroke-width:1.8;opacity:0;transition:opacity 160ms ease}
.pa-pq{stroke-dasharray:2.4 2.4}
.pa-pa{stroke-width:2;stroke-linecap:round}
.pa-pk{fill:none;stroke:var(--pa-ok);stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:14;stroke-dashoffset:14;transition:stroke-dashoffset 240ms var(--pa-ease) 80ms}
.pa-sg,.pa-ic{fill:none;stroke:var(--pa-accent);stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;opacity:0;transition:opacity 160ms ease}
.pa-pin.queued .pa-pq,.pa-pin.working .pa-pa{opacity:1}
.pa-pin.needs-input .pa-pdisc{box-shadow:inset 0 0 0 1.5px rgba(246,184,102,.95),0 0 14px 1px rgba(246,184,102,.45),0 6px 16px -6px rgba(0,0,0,.7)}
.pa-pin.needs-input .pa-pa{opacity:1;stroke:var(--pa-warm)}
.pa-pin.done .pa-pk{stroke-dashoffset:0}
.pa-pin.done .pa-pdisc{box-shadow:inset 0 0 0 1.5px rgba(121,226,176,.9),0 6px 16px -6px rgba(0,0,0,.7)}
.pa-pin.done::after{background:var(--pa-ok)}
.pa-pin.answered .pa-sg{opacity:1}
.pa-pin.no-change .pa-pdisc{box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.35),0 6px 16px -6px rgba(0,0,0,.7)}
.pa-pin.no-change .pa-pk{stroke:var(--pa-tx3);stroke-dashoffset:0;opacity:.8}
.pa-pin.no-change::after{background:var(--pa-tx3)}
.pa-pin.error .pa-pdisc{box-shadow:inset 0 0 0 1.5px rgba(255,138,128,.95),0 6px 16px -6px rgba(0,0,0,.7)}
.pa-pin.error .pa-ic-wrong{opacity:1;stroke:var(--pa-bad)}
.pa-pin.error::after{background:var(--pa-bad)}
.pa-pin.undone .pa-pq{opacity:.7;stroke:var(--pa-tx3)}
.pa-pin.undone .pa-pdisc{box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.25),0 6px 16px -6px rgba(0,0,0,.7)}
.pa-pin.undone::after{background:var(--pa-tx3)}
.pa-pin.edge{pointer-events:auto}
.pa-ring{position:absolute;left:4px;top:4px;width:24px;height:24px;border-radius:50%;box-shadow:0 0 0 1.5px var(--pa-accent);opacity:0;pointer-events:none}
.pa-edgemark{position:absolute;left:0;top:0;display:flex;align-items:center;gap:6px;height:28px;padding:0 12px 0 8px;border-radius:999px;background:rgba(19,20,24,.88);backdrop-filter:blur(14px) saturate(160%);-webkit-backdrop-filter:blur(14px) saturate(160%);box-shadow:inset 0 0 0 1px rgba(169,155,255,.45),0 8px 22px -10px rgba(0,0,0,.7);color:var(--pa-tx);font-weight:600;font-size:12px;white-space:nowrap;pointer-events:auto;cursor:pointer;will-change:transform;transition:transform 120ms var(--pa-ease)}
.pa-edgemark svg{width:14px;height:14px;color:var(--pa-accent);flex:none}
.pa-cardwrap{position:absolute;left:0;top:0;pointer-events:auto;will-change:transform}
.pa-card{width:250px;padding:10px;border-radius:14px;background:rgba(30,31,37,.95);backdrop-filter:blur(18px) saturate(150%);-webkit-backdrop-filter:blur(18px) saturate(150%);box-shadow:inset 0 1px 0 rgba(255,255,255,.07),0 18px 40px -16px rgba(0,0,0,.75);transform-origin:50% 100%}
.pa-card-t{font-weight:600;font-size:13.5px;line-height:1.3}
.pa-card-s{margin-top:2px;font-size:12px;color:var(--pa-tx2)}
.pa-card-a{margin-top:6px;font-size:12px;color:var(--pa-tx2);text-decoration:underline;text-decoration-color:rgba(255,255,255,.2);text-underline-offset:2px;cursor:default}
.pa-card-row{display:flex;gap:6px;margin-top:8px}
.pa-card-head{display:flex;align-items:center;gap:10px}
.pa-card-head .pa-card-t{flex:1;min-width:0}
.pa-card-thumb{flex:none;width:64px;height:48px;border-radius:8px;overflow:hidden;background:#0f1013;box-shadow:inset 0 0 0 1px rgba(255,255,255,.08)}
.pa-card-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.pa-hold{display:flex;align-items:center;justify-content:center;width:100%;height:28px;margin-top:8px;border-radius:999px;box-shadow:inset 0 0 0 1px rgba(255,255,255,.14);color:var(--pa-tx2);font-weight:500;font-size:12.5px;touch-action:none;user-select:none;-webkit-user-select:none;transition:background 160ms ease,color 160ms ease,transform 120ms var(--pa-ease)}
.pa-hold:hover{background:rgba(255,255,255,.06);color:var(--pa-tx)}
.pa-hold:active,.pa-hold.on{transform:scale(.98)}
.pa-hold.on{background:var(--pa-accent);color:var(--pa-ink);box-shadow:none}
.pa-before{position:fixed;display:flex;align-items:center;gap:7px;padding:5px 12px 5px 10px;border-radius:999px;background:rgba(19,20,24,.82);backdrop-filter:blur(14px) saturate(160%);-webkit-backdrop-filter:blur(14px) saturate(160%);box-shadow:inset 0 0 0 1px rgba(255,255,255,.09),0 10px 28px -12px rgba(0,0,0,.7);font-weight:600;color:var(--pa-tx);pointer-events:none}
.pa-before i{width:7px;height:7px;border-radius:50%;background:var(--pa-warm)}
.pa-edge{position:absolute;pointer-events:auto}
@media (prefers-reduced-transparency:reduce){.pa-bub,.pa-card,.pa-pill{background:#1c1d22;backdrop-filter:none;-webkit-backdrop-filter:none}.pa-tail{background:#1c1d22}}
@media (prefers-contrast:more){.pa-bub,.pa-card{box-shadow:inset 0 0 0 1px rgba(255,255,255,.5)}}
`
