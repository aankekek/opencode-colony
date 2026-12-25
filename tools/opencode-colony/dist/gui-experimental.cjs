"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const e=require("solid-js/web"),ie=require("@opencode/plugin/gui"),t=require("solid-js"),ye=require("effect");function ae(o){return typeof o=="object"&&o!==null&&!Array.isArray(o)}function pe(o){return{"~standard":{version:1,vendor:"opencode-colony",validate(s){const a=o(s);return a?{issues:[{message:a}]}:{value:s}}}}}function fe(o){return{"~standard":{version:1,vendor:"opencode-colony",validate(s){const a=s===void 0?{}:s;if(!ae(a))return{issues:[{message:"input must be an object"}]};const w=o(a);return w?{issues:[{message:w}]}:{value:a}}}}}const ze={id:"local.opencode-colony",methods:{getBoardInfo:{input:fe(()=>null),output:pe(o=>ae(o)&&typeof o.url=="string"&&typeof o.colonyId=="string"?null:"output must be ColonyBoardInfo")},getColonySnapshot:{input:fe(o=>o.sessionId!==void 0&&typeof o.sessionId!="string"?"sessionId must be a string":o.colonyId!==void 0&&typeof o.colonyId!="string"?"colonyId must be a string":null),output:pe(o=>ae(o)&&Array.isArray(o.members)&&Array.isArray(o.board_posts)&&Array.isArray(o.file_locks)?null:"output must be ColonySnapshot")},listColonies:{input:fe(o=>o.limit!==void 0&&typeof o.limit!="number"?"limit must be a number":null),output:pe(o=>ae(o)&&Array.isArray(o.colonies)?null:"output must contain colonies array")},completeColony:{input:fe(o=>typeof o.colonyId!="string"?"colonyId must be a string":typeof o.callerSessionId!="string"||!o.callerSessionId.trim()?"callerSessionId is required":o.exitSession!==void 0&&typeof o.exitSession!="boolean"?"exitSession must be a boolean":o.sessionId!==void 0&&typeof o.sessionId!="string"?"sessionId must be a string":null),output:pe(o=>ae(o)&&typeof o.ok=="boolean"?null:"output must contain ok boolean")},killMember:{input:fe(o=>typeof o.colonyId!="string"?"colonyId must be a string":typeof o.handle!="string"?"handle must be a string":typeof o.callerSessionId!="string"||!o.callerSessionId.trim()?"callerSessionId is required":null),output:pe(o=>ae(o)&&typeof o.ok=="boolean"?null:"output must contain ok boolean")},getRoleConfig:{input:fe(o=>o.sessionId!==void 0&&typeof o.sessionId!="string"?"sessionId must be a string":o.colonyId!==void 0&&typeof o.colonyId!="string"?"colonyId must be a string":null),output:pe(o=>ae(o)&&ae(o.roleModels)&&Array.isArray(o.models)?null:"output must be ColonyRoleConfig")},setRoleModel:{input:fe(o=>typeof o.role!="string"?"role must be a string":typeof o.model!="string"?"model must be a string":o.colonyId!==void 0&&typeof o.colonyId!="string"?"colonyId must be a string":o.sessionId!==void 0&&typeof o.sessionId!="string"?"sessionId must be a string":null),output:pe(o=>ae(o)&&typeof o.ok=="boolean"?null:"output must be SetRoleModelResult")},setAutoSpawnVerifier:{input:fe(o=>typeof o.enabled=="boolean"?null:"enabled must be a boolean"),output:pe(o=>ae(o)&&typeof o.ok=="boolean"&&typeof o.autoSpawnVerifier=="boolean"?null:"output must contain ok and autoSpawnVerifier booleans")},previewUninstall:{input:fe(()=>null),output:pe(o=>ae(o)&&Array.isArray(o.categories)&&Array.isArray(o.preserved)&&typeof o.confirmationNonce=="string"&&o.confirmationNonce.length>0?null:"output must be UninstallPlan with confirmationNonce")},executeUninstall:{input:fe(o=>o.categories!==void 0&&!ae(o.categories)?"categories must be an object":typeof o.confirmationNonce!="string"||!o.confirmationNonce.trim()?"confirmationNonce is required":null),output:pe(o=>ae(o)&&typeof o.ok=="boolean"&&Array.isArray(o.verification)?null:"output must be UninstallResult")}},events:{changed:{schema:pe(o=>ae(o)&&typeof o.colonyId=="string"&&typeof o.reason=="string"?null:"event must contain colonyId and reason")}}},Pe=`
.colony-gui-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--background-base, #141413);
  color: var(--text-base, #b5b4b0);
  font-size: 12px;
}

.colony-gui-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--surface-raised-base, #1d1d1c);
}

.colony-gui-select {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--background-base, #141413);
  color: var(--text-strong, #ededec);
  font-size: 12px;
}

.colony-gui-empty {
  padding: 16px 14px;
  font-size: 12px;
  color: var(--text-weak, #8a8984);
}

.colony-gui-bottom-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 4px 12px;
  font-size: 11px;
  border-top: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--surface-raised-base, #1d1d1c);
  color: var(--text-weak, #8a8984);
}

.colony-gui-iframe {
  width: 100%;
  height: 100%;
  border: 0;
  flex: 1;
}

.colony-overlay-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 6px 4px 4px;
  color: var(--text-base, #b5b4b0);
  font-size: 13px;
}

.colony-overlay-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--surface-raised-base, #1d1d1c);
  border: 1px solid var(--border-weak-base, #2f2f2d);
}

.colony-overlay-top.is-buzzing {
  border-color: rgba(74, 222, 128, 0.35);
  background: linear-gradient(135deg, rgba(74, 222, 128, 0.07), var(--surface-raised-base, #1d1d1c) 60%);
}

.colony-overlay-top.is-alert {
  border-color: rgba(245, 166, 35, 0.45);
}

.colony-overlay-status {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.colony-overlay-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: var(--surface-base-hover, #262625);
  color: var(--text-strong, #ededec);
  white-space: nowrap;
}

.colony-overlay-badge.is-buzzing {
  background: rgba(74, 222, 128, 0.14);
  color: #86efac;
}

.colony-overlay-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--text-weak, #8a8984);
}

.colony-overlay-badge.is-buzzing .colony-overlay-dot {
  background: #4ade80;
  box-shadow: 0 0 8px rgba(74, 222, 128, 0.7);
}

.colony-overlay-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 4px;
}

.colony-overlay-meta strong {
  color: var(--text-strong, #ededec);
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.colony-overlay-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.colony-overlay-stat {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--background-base, #141413);
  border: 1px solid var(--border-weak-base, #2f2f2d);
  color: var(--text-weak, #8a8984);
}

.colony-overlay-stat.is-warn {
  color: #f5b942;
  border-color: rgba(245, 166, 35, 0.4);
}

.colony-overlay-stat.is-danger {
  color: var(--icon-critical-base, #e05252);
  border-color: rgba(224, 82, 82, 0.4);
}

.colony-overlay-roster {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--background-base, #141413);
  border: 1px solid var(--border-weak-base, #2f2f2d);
  max-height: 76px;
  overflow-y: auto;
}

.colony-overlay-member-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--surface-raised-base, #1d1d1c);
  border: 1px solid var(--border-weak-base, #2f2f2d);
  color: var(--text-base, #b5b4b0);
}

.colony-overlay-member-chip.is-working {
  border-color: rgba(74, 222, 128, 0.4);
  color: var(--text-strong, #ededec);
}

.colony-overlay-member-chip.is-killed {
  opacity: 0.45;
}

.colony-overlay-member-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--text-weak, #8a8984);
}

.colony-overlay-member-chip.is-working .colony-overlay-member-dot {
  background: #4ade80;
}

.colony-overlay-member-handle {
  font-weight: 600;
}

.colony-overlay-member-model {
  font-family: var(--font-family-mono, monospace);
  font-size: 10px;
  color: var(--text-weak, #8a8984);
}

.colony-overlay-error {
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--icon-critical-base, #e05252);
  background: rgba(224, 82, 82, 0.12);
}

.colony-overlay-loading {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px 8px;
  color: var(--text-weak, #8a8984);
}

.colony-overlay-roles {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.colony-overlay-role-card {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  padding: 12px;
  border-radius: 10px;
  background: var(--surface-raised-base, #1d1d1c);
  border: 1px solid var(--border-weak-base, #2f2f2d);
  min-width: 0;
}

.colony-overlay-role-card.is-dirty {
  border-color: rgba(245, 166, 35, 0.6);
  background: linear-gradient(180deg, rgba(245, 166, 35, 0.06), var(--surface-raised-base, #1d1d1c) 55%);
}

.colony-overlay-role-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.colony-overlay-role-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.colony-overlay-role-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.colony-overlay-role-title strong {
  color: var(--text-strong, #ededec);
  font-size: 13px;
}

.colony-overlay-role-badges {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.colony-overlay-dirty-pill {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(245, 166, 35, 0.16);
  color: #f5b942;
}

.colony-overlay-role-count {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface-base-hover, #262625);
  color: var(--text-weak, #8a8984);
}

.colony-overlay-role-count.is-working {
  background: rgba(74, 222, 128, 0.14);
  color: #86efac;
}

.colony-overlay-role-sub {
  font-size: 11px;
  color: var(--text-weak, #8a8984);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.colony-overlay-role-warn {
  font-size: 11px;
  color: #f5b942;
}

.colony-overlay-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.colony-overlay-select-wrap {
  width: 100%;
  min-width: 0;
}

.colony-overlay-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 8px;
  border-top: 1px solid var(--border-weak-base, #2f2f2d);
}

.colony-overlay-footer-note {
  font-size: 11px;
  color: var(--text-weak, #8a8984);
}

.colony-overlay-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.colony-model-select {
  position: relative;
  width: 100%;
}

.colony-model-select-trigger {
  width: 100%;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--background-base, #141413);
  color: var(--text-strong, #ededec);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.colony-model-select-trigger:hover:not(:disabled) {
  border-color: var(--text-weak, #8a8984);
}

.colony-model-select-trigger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.colony-model-select-value {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.colony-model-select-caret {
  font-size: 11px;
  color: var(--text-weak, #8a8984);
  flex-shrink: 0;
}

.colony-model-select-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  z-index: 60;
  display: flex;
  flex-direction: column;
  border-radius: 8px;
  border: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--background-base, #141413);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  overflow: hidden;
}

.colony-model-select-menu-upward {
  top: auto;
  bottom: calc(100% + 4px);
}

.colony-model-select-search-wrap {
  padding: 6px;
  border-bottom: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--surface-raised-base, #1d1d1c);
}

.colony-model-select-search {
  width: 100%;
  box-sizing: border-box;
  padding: 5px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--background-base, #141413);
  color: var(--text-strong, #ededec);
  font-size: 12px;
  outline: none;
}

.colony-model-select-search:focus {
  border-color: var(--text-weak, #8a8984);
}

.colony-model-select-list {
  max-height: 220px;
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.colony-model-select-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text-base, #b5b4b0);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.colony-model-select-item:hover,
.colony-model-select-item.is-selected {
  background: var(--surface-base-hover, #262625);
  color: var(--text-strong, #ededec);
}

.colony-model-select-item-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.colony-model-select-item-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.colony-model-select-badge {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(245, 166, 35, 0.16);
  color: #f5b942;
  white-space: nowrap;
}

.colony-model-select-check {
  font-size: 11px;
  color: var(--text-strong, #ededec);
}

.colony-model-select-empty {
  padding: 12px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--text-weak, #8a8984);
}

.colony-onboard-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 6px 4px 4px;
  color: var(--text-base, #b5b4b0);
  font-size: 13px;
}

.colony-onboard-question {
  margin: 0 0 12px;
  color: var(--text-strong, #ededec);
  font-size: 13px;
}

.colony-onboard-mode-cards,
.colony-onboard-choices {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.colony-onboard-mode-card,
.colony-onboard-option-card,
.colony-onboard-custom-card {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--surface-raised-base, #1d1d1c);
  color: var(--text-base, #b5b4b0);
  text-align: left;
  cursor: pointer;
}

.colony-onboard-mode-card:hover:not(:disabled),
.colony-onboard-option-card:hover {
  background: var(--surface-base-hover, #262625);
  border-color: var(--text-weak, #8a8984);
}

.colony-onboard-option-card.is-selected,
.colony-onboard-custom-card.is-selected,
.colony-onboard-mode-card.is-primary {
  border-color: rgba(245, 166, 35, 0.55);
}

.colony-onboard-custom-card {
  cursor: default;
  gap: 8px;
}

.colony-onboard-option-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--text-strong, #ededec);
}

.colony-onboard-mode-desc,
.colony-onboard-option-sub,
.colony-onboard-custom-head span {
  margin: 0;
  font-size: 12px;
  color: var(--text-weak, #8a8984);
}

.colony-onboard-custom-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.colony-onboard-custom-head strong {
  color: var(--text-strong, #ededec);
  font-size: 12px;
}

.colony-onboard-rec-grid {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--background-base, #141413);
}

.colony-onboard-rec-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 11px;
}

.colony-onboard-rec-role {
  color: var(--text-weak, #8a8984);
  font-weight: 600;
}

.colony-onboard-rec-spec {
  color: var(--text-strong, #ededec);
  font-family: var(--font-family-mono, monospace);
}

.colony-onboard-step {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.colony-onboard-step-head h3 {
  margin: 6px 0 4px;
  font-size: 15px;
  color: var(--text-strong, #ededec);
}

.colony-onboard-step-head p {
  margin: 0;
  font-size: 12px;
  color: var(--text-weak, #8a8984);
}

.colony-onboard-step-pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--surface-base-hover, #262625);
  color: var(--text-strong, #ededec);
}

.colony-onboard-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 4px;
}

.colony-onboard-footer-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.colony-uninstall-root,
.colony-uninstall-plan,
.colony-uninstall-report {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--text-base, #b5b4b0);
  font-size: 12px;
}

.colony-uninstall-intro {
  margin: 0;
  color: var(--text-base, #b5b4b0);
}

.colony-uninstall-categories {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 4px;
}

.colony-uninstall-card {
  border-radius: 8px;
  border: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--surface-raised-base, #1d1d1c);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.colony-uninstall-card.is-checked {
  border-color: rgba(245, 166, 35, 0.45);
}

.colony-uninstall-card-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  cursor: pointer;
}

.colony-uninstall-card-title {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.colony-uninstall-card-title strong {
  color: var(--text-strong, #ededec);
  font-size: 13px;
}

.colony-uninstall-card-title span {
  color: var(--text-weak, #8a8984);
  font-size: 11px;
}

.colony-uninstall-count {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--surface-base-hover, #262625);
  color: var(--text-weak, #8a8984);
  white-space: nowrap;
}

.colony-uninstall-empty {
  font-size: 11px;
  color: var(--text-weak, #8a8984);
  padding-left: 24px;
}

.colony-uninstall-items {
  margin: 0;
  padding-left: 24px;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 120px;
  overflow-y: auto;
}

.colony-uninstall-items li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 11px;
}

.colony-uninstall-kind {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--background-base, #141413);
  border: 1px solid var(--border-weak-base, #2f2f2d);
  color: var(--text-weak, #8a8984);
  font-size: 10px;
}

.colony-uninstall-path {
  color: var(--text-strong, #ededec);
  font-family: var(--font-family-mono, monospace);
  word-break: break-all;
}

.colony-uninstall-detail {
  color: var(--text-weak, #8a8984);
  font-size: 11px;
}

.colony-uninstall-preserved {
  border-radius: 8px;
  border: 1px solid var(--border-weak-base, #2f2f2d);
  background: var(--background-base, #141413);
  padding: 10px 12px;
}

.colony-uninstall-preserved strong {
  color: var(--text-strong, #ededec);
  display: block;
  margin-bottom: 4px;
}

.colony-uninstall-preserved ul,
.colony-uninstall-list {
  margin: 0;
  padding-left: 18px;
  color: var(--text-weak, #8a8984);
  font-size: 11px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.colony-uninstall-banner {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border-weak-base, #2f2f2d);
}

.colony-uninstall-banner.is-ok {
  background: rgba(74, 222, 128, 0.1);
  border-color: rgba(74, 222, 128, 0.35);
}

.colony-uninstall-banner.is-warn {
  background: rgba(224, 82, 82, 0.12);
  border-color: rgba(224, 82, 82, 0.4);
}

.colony-uninstall-banner strong {
  color: var(--text-strong, #ededec);
}

.colony-uninstall-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.colony-uninstall-section strong {
  color: var(--text-strong, #ededec);
}

.colony-uninstall-checks {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.colony-uninstall-check-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--surface-raised-base, #1d1d1c);
}

.colony-uninstall-check-row.is-pass > span {
  color: #4ade80;
  font-weight: 700;
}

.colony-uninstall-check-row.is-fail > span {
  color: var(--icon-critical-base, #e05252);
  font-weight: 700;
}

.colony-uninstall-code {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--background-base, #141413);
  border: 1px solid var(--border-weak-base, #2f2f2d);
  color: var(--text-strong, #ededec);
  font-family: var(--font-family-mono, monospace);
  font-size: 11px;
  white-space: pre-wrap;
}

.colony-uninstall-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 4px;
}

.colony-overlay-exit-confirm {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid rgba(224, 82, 82, 0.45);
  background: rgba(224, 82, 82, 0.1);
  color: var(--text-strong, #ededec);
  font-size: 12px;
}

.colony-overlay-exit-confirm-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
`,xe={coordinator:{role:"coordinator",title:"Coordinator",subtitle:"@coordinator — leads planning, spawning & board coordination",displayLabel:"Muse Spark 1.3 · xhigh",patterns:[/^muse-spark-1\.3/i,/muse[\s._-]*spark[\s._-]*1\.3/i],preferredProviders:["opencode-go","opencode"],preferredVariant:"xhigh",fallbackSpec:"opencode-go/muse-spark-1.3-contributor#xhigh"},worker:{role:"worker",title:"Worker",subtitle:"@worker — executes tasks (changing mid-colony stops, switches & reruns)",displayLabel:"DeepSeek V4.1 Flash · high",patterns:[/^deepseek-v4\.1-flash$/i,/deepseek[\s._-]*v?4\.1[\s._-]*flash/i],preferredProviders:["opencode-go","opencode"],preferredVariant:"high",fallbackSpec:"opencode-go/deepseek-v4.1-flash#high"},verifier:{role:"verifier",title:"Verifier",subtitle:"@verifier — independent verification gate (changing mid-colony stops, switches & reruns)",displayLabel:"DeepSeek V4.1 Flash · max",patterns:[/^deepseek-v4\.1-flash$/i,/deepseek[\s._-]*v?4\.1[\s._-]*flash/i],preferredProviders:["opencode-go","opencode"],preferredVariant:"max",fallbackSpec:"opencode-go/deepseek-v4.1-flash#max"},monitor:{role:"monitor",title:"Monitor",subtitle:"@monitor — watches stalls and nudges blocked threads",displayLabel:"GLM 5.3 Flash · default",patterns:[/^glm-5\.3-flash$/i,/glm[\s._-]*5\.3[\s._-]*flash/i],preferredProviders:["opencode-go","opencode"],preferredVariant:void 0,fallbackSpec:"opencode-go/glm-5.3-flash"}};function Me(o,s){const a={};for(const w of["coordinator","worker","verifier","monitor"]){const c=xe[w];let k;for(const C of c.preferredProviders)if(k=o.find(l=>l.providerID.toLowerCase()===C.toLowerCase()&&c.patterns.some(y=>y.test(l.id)||(l.name?y.test(l.name):!1))),k)break;if(k||(k=o.find(C=>c.patterns.some(l=>l.test(C.id)||(C.name?l.test(C.name):!1)))),k){const C=`${k.providerID}/${k.id}`;if(c.preferredVariant){const l=(k.variants??[]).find(y=>y.toLowerCase()===c.preferredVariant.toLowerCase());a[w]=l?`${C}#${l}`:C}else a[w]=C}else{const C=s?.[w];a[w]=C&&C.trim()?C.trim():c.fallbackSpec}}return a}function Le(o,s,a){const w=[],c=new Set;for(const l of o){const y=`${l.providerID}/${l.id}`;c.has(y)||(c.add(y),w.push({spec:y,label:l.name?`${y} (${l.name})`:y}));for(const D of l.variants??[]){const x=`${y}#${D}`;c.has(x)||(c.add(x),w.push({spec:x,label:x}))}}if(s&&!c.has(s)&&(c.add(s),w.push({spec:s,label:s})),a&&!c.has(a)&&(c.add(a),w.push({spec:a,label:a})),w.sort((l,y)=>l.label.localeCompare(y.label,void 0,{sensitivity:"base",numeric:!0})),!a)return w;let k;const C=[];for(const l of w)l.spec===a?k={...l,isRecommended:!0}:C.push(l);return k?[k,...C]:C}var Oe=e.template('<div role=listbox><div class=colony-model-select-search-wrap><input type=search class=colony-model-select-search placeholder="Search models..."></div><div class=colony-model-select-list>'),Ue=e.template("<div class=colony-model-select><button type=button class=colony-model-select-trigger aria-haspopup=listbox><span class=colony-model-select-value></span><span class=colony-model-select-caret aria-hidden=true>▾"),De=e.template("<div class=colony-model-select-empty>No matching models"),Ne=e.template("<span class=colony-model-select-badge>Recommended"),je=e.template("<span class=colony-model-select-check aria-hidden=true>✓"),Ve=e.template("<button type=button role=option><span class=colony-model-select-item-label></span><span class=colony-model-select-item-right>");function Be(o){const[s,a]=t.createSignal(!1),[w,c]=t.createSignal("");let k,C;const l=t.createMemo(()=>{const x=w().trim().toLowerCase();if(!x)return o.options;const L=x.split(/\s+/).filter(Boolean);return o.options.filter(U=>{const n=`${U.label} ${U.spec}`.toLowerCase();return L.every(g=>n.includes(g))})}),y=t.createMemo(()=>{const x=o.value;if(!x)return o.placeholder??"Select model...";const L=o.options.find(U=>U.spec===x);return L?L.label:x});t.createEffect(()=>{if(!s())return;c(""),queueMicrotask(()=>{C?.focus()});const x=U=>{k&&!k.contains(U.target)&&a(!1)},L=U=>{U.key==="Escape"&&(U.stopPropagation(),a(!1))};document.addEventListener("mousedown",x),document.addEventListener("keydown",L,!0),t.onCleanup(()=>{document.removeEventListener("mousedown",x),document.removeEventListener("keydown",L,!0)})});const D=x=>{a(!1),c(""),x!==o.value&&o.onChange(x)};return(()=>{var x=Ue(),L=x.firstChild,U=L.firstChild,n=k;return typeof n=="function"?e.use(n,x):k=x,L.$$click=()=>{o.disabled||a(g=>!g)},e.insert(U,y),e.insert(x,e.createComponent(t.Show,{get when(){return s()},get children(){var g=Oe(),R=g.firstChild,u=R.firstChild,h=R.nextSibling;u.$$keydown=I=>{if(I.key==="Enter"){if(I.preventDefault(),w().trim().length>0){const N=l()[0];N&&D(N.spec)}}else I.key==="Escape"&&(I.preventDefault(),I.stopPropagation(),a(!1))},u.$$input=I=>c(I.currentTarget.value);var M=C;return typeof M=="function"?e.use(M,u):C=u,e.insert(h,e.createComponent(t.Show,{get when(){return l().length>0},get fallback(){return De()},get children(){return e.createComponent(t.For,{get each(){return l()},children:I=>{const N=()=>I.spec===o.value;return(()=>{var G=Ve(),f=G.firstChild,p=f.nextSibling;return G.$$click=()=>D(I.spec),e.insert(f,()=>I.label),e.insert(p,e.createComponent(t.Show,{get when(){return I.isRecommended},get children(){return Ne()}}),null),e.insert(p,e.createComponent(t.Show,{get when(){return N()},get children(){return je()}}),null),e.effect($=>{var Q=N(),q=`colony-model-select-item${N()?" is-selected":""}`;return Q!==$.e&&e.setAttribute(G,"aria-selected",$.e=Q),q!==$.t&&e.className(G,$.t=q),$},{e:void 0,t:void 0}),G})()}})}})),e.effect(I=>{var N=`colony-model-select-menu${o.menuUpward?" colony-model-select-menu-upward":""}`,G=`${o.ariaLabel} options`;return N!==I.e&&e.className(g,I.e=N),G!==I.t&&e.setAttribute(g,"aria-label",I.t=G),I},{e:void 0,t:void 0}),e.effect(()=>u.value=w()),g}}),null),e.effect(g=>{var R=o.disabled,u=o.ariaLabel,h=s();return R!==g.e&&(L.disabled=g.e=R),u!==g.t&&e.setAttribute(L,"aria-label",g.t=u),h!==g.a&&e.setAttribute(L,"aria-expanded",g.a=h),g},{e:void 0,t:void 0,a:void 0}),x})()}e.delegateEvents(["click","input","keydown"]);function _e(){let o=!1;return t.onCleanup(()=>{o=!0}),()=>o}var Fe=e.template('<span class="colony-overlay-stat is-danger">Quota paused'),qe=e.template('<span class="colony-overlay-stat is-warn">Stalled'),Te=e.template("<div class=colony-overlay-exit-confirm><span>Stop active workers, release file locks, restore original composer, and remove all Colony UI from this session?</span><div class=colony-overlay-exit-confirm-actions>"),We=e.template('<div class=colony-overlay-roster aria-label="Active colony members">'),Ge=e.template("<div class=colony-overlay-error>"),Qe=e.template("<div class=colony-overlay-roles>"),Ke=e.template("<span> role change<!> ready"),Ye=e.template("<div class=colony-overlay-root><div><div class=colony-overlay-status><span><span class=colony-overlay-dot aria-hidden=true></span></span><div class=colony-overlay-meta><strong></strong><div class=colony-overlay-stats><span class=colony-overlay-stat> active</span><span class=colony-overlay-stat> waiting</span><span class=colony-overlay-stat> posts</span></div></div></div><div class=colony-overlay-actions></div></div><div class=colony-overlay-footer><div class=colony-overlay-footer-note></div><div class=colony-overlay-footer-actions>"),He=e.template("<span class=colony-overlay-member-model>"),Ze=e.template("<span><span class=colony-overlay-member-dot aria-hidden=true></span><span class=colony-overlay-member-handle>@"),Je=e.template("<div class=colony-overlay-loading><span>Loading role models..."),Xe=e.template("<span class=colony-overlay-dirty-pill>Modified"),eo=e.template("<span>"),oo=e.template("<span class=colony-overlay-role-warn>Applying will interrupt & rerun <!> working "),to=e.template("<div><div class=colony-overlay-role-info><div class=colony-overlay-role-head><span class=colony-overlay-role-title><span aria-hidden=true></span><strong></strong></span><div class=colony-overlay-role-badges></div></div><span class=colony-overlay-role-sub></span></div><div class=colony-overlay-select-wrap>"),no=e.template("<span>No pending model changes — running members are untouched.");const Ae=[{role:"coordinator",icon:"🧭",title:"Coordinator",subtitle:"Plans, spawns & coordinates the board"},{role:"worker",icon:"🛠️",title:"Worker",subtitle:"Executes assigned tasks & edits"},{role:"verifier",icon:"🛡️",title:"Verifier",subtitle:"Read-only independent PASS/FAIL gate"},{role:"monitor",icon:"📡",title:"Monitor",subtitle:"Detects stalls & nudges blocked threads"}];function ro(o,s){if(!o)return"";const a=o.includes("/")?o.split("/").slice(1).join("/"):o;return s?`${a}#${s}`:a}function lo(o){const{Button:s,Dialog:a,Loader:w}=o.ctx.ui,[c,k]=t.createSignal(null),[C,l]=t.createSignal({}),[y,D]=t.createSignal(!0),[x,L]=t.createSignal(!1),[U,n]=t.createSignal(!1),[g,R]=t.createSignal(!1),[u,h]=t.createSignal(null),M=_e(),I=async()=>{D(!0),h(null);try{const m=await o.loadRoleConfig();if(M())return;k(m),m?.roleModels&&l({...m.roleModels})}catch(m){if(M())return;h(m instanceof Error?m.message:String(m))}finally{M()||D(!1)}};t.onMount(()=>{I()});const N=m=>c()?.roleModels[m]??"",G=m=>C()[m]??N(m),f=m=>Le(c()?.models??[],G(m)),p=m=>{const A=o.snapshot();if(!A)return{working:0,waiting:0};let E=0,S=0;for(const V of A.members){if((V.role??"").toLowerCase()!==m)continue;const v=V.state.toLowerCase();v==="working"||v==="active"?E++:(v==="waiting"||v==="idle")&&S++}return{working:E,waiting:S}},$=t.createMemo(()=>Ae.filter(m=>{const A=N(m.role),E=G(m.role);return!!E&&E!==A})),Q=t.createMemo(()=>$().length>0),q=t.createMemo(()=>{let m=0;for(const A of $())A.role!=="coordinator"&&(m+=p(A.role).working);return m}),K=(m,A)=>{A&&(h(null),l(E=>({...E,[m]:A})))},ee=()=>{const m=c()?.roleModels;m&&l({...m}),h(null)},te=async()=>{const m=$();if(m.length===0||x())return;L(!0),h(null);const A={...c()?.roleModels??{}},E=[],S=[],V=[];try{for(const v of m){const j=G(v.role),P=await o.onSetRoleModel(v.role,j);if(M())return;if(!P||!P.ok){V.push(`${v.title}: ${P?.error??"failed"}`);continue}A[v.role]=P.model,E.push(`${v.title} → ${P.model}`);for(const O of P.rerunMembers)S.includes(O)||S.push(O)}if(k(v=>v&&{...v,roleModels:{...v.roleModels,...A}}),V.length>0){const v=V.join("; ");h(v),o.ctx.toast.show({title:"Some role switches failed",description:v,variant:"error"})}else o.ctx.toast.show({title:`Updated ${E.length} role${E.length===1?"":"s"}`,description:S.length>0?`Switched & rerunning: ${S.map(v=>`@${v}`).join(", ")}`:E.join(" · "),variant:"success"})}catch(v){if(M())return;const j=v instanceof Error?v.message:String(v);h(j),o.ctx.toast.show({title:"Failed to apply role models",description:j,variant:"error"})}finally{M()||L(!1)}},Z=t.createMemo(()=>o.snapshot()?.members??[]);return e.createComponent(a,{title:"🐝 Colony Control",size:"large",get children(){var m=Ye(),A=m.firstChild,E=A.firstChild,S=E.firstChild;S.firstChild;var V=S.nextSibling,v=V.firstChild,j=v.nextSibling,P=j.firstChild,O=P.firstChild,Y=P.nextSibling,ne=Y.firstChild,re=Y.nextSibling,H=re.firstChild,oe=E.nextSibling,F=A.nextSibling,T=F.firstChild,de=T.nextSibling;return e.insert(S,()=>o.isBuzzing()?"🐝 Colony: Buzzing":"🐝 Colony: Dozing",null),e.insert(v,()=>o.snapshot()?.title??"No active colony"),e.insert(P,()=>o.counts().active,O),e.insert(Y,()=>o.counts().waiting,ne),e.insert(re,()=>o.counts().posts,H),e.insert(j,e.createComponent(t.Show,{get when(){return o.counts().paused},get children(){return Fe()}}),null),e.insert(j,e.createComponent(t.Show,{get when(){return e.memo(()=>!!o.counts().stalled)()&&!o.counts().paused},get children(){return qe()}}),null),e.insert(oe,e.createComponent(t.Show,{get when(){return o.onExitColonyMode},get children(){return e.createComponent(s,{variant:"danger",size:"small",get disabled(){return x()||g()},onClick:async()=>{if(o.snapshot()?.status==="running"){n(!0);return}R(!0);try{await o.onExitColonyMode?.(),M()||o.onClose()}finally{M()||R(!1)}},get children(){return e.memo(()=>!!g())()?"Exiting...":o.snapshot()?.status==="running"?"Stop & Exit":"Exit Colony"}})}}),null),e.insert(oe,e.createComponent(t.Show,{get when(){return o.onOpenSetupWizard},get children(){return e.createComponent(s,{variant:"ghost",size:"small",onClick:()=>o.onOpenSetupWizard?.(),children:"Setup Wizard"})}}),null),e.insert(oe,e.createComponent(s,{variant:"contrast",size:"small",onClick:()=>{o.onOpenBoard(),o.onClose()},children:"Open Board"}),null),e.insert(m,e.createComponent(t.Show,{get when(){return U()},get children(){var z=Te(),B=z.firstChild,J=B.nextSibling;return e.insert(J,e.createComponent(s,{variant:"ghost",size:"small",get disabled(){return g()},onClick:()=>n(!1),children:"Cancel"}),null),e.insert(J,e.createComponent(s,{variant:"danger",size:"small",get disabled(){return g()},onClick:async()=>{R(!0);try{await o.onExitColonyMode?.(),M()||o.onClose()}finally{M()||R(!1)}},get children(){return g()?"Stopping...":"Confirm Stop & Exit"}}),null),z}}),F),e.insert(m,e.createComponent(t.Show,{get when(){return Z().length>0},get children(){var z=We();return e.insert(z,e.createComponent(t.For,{get each(){return Z()},children:B=>{const J=B.state.toLowerCase(),se=J==="working"||J==="active",me=J==="killed",be=ro(B.model,B.variant);return(()=>{var r=Ze(),i=r.firstChild,d=i.nextSibling;return d.firstChild,e.className(r,`colony-overlay-member-chip${se?" is-working":""}${me?" is-killed":""}`),e.insert(d,()=>B.handle,null),e.insert(r,e.createComponent(t.Show,{when:be,get children(){var b=He();return e.insert(b,be),b}}),null),r})()}})),z}}),F),e.insert(m,e.createComponent(t.Show,{get when(){return u()},get children(){var z=Ge();return e.insert(z,u),z}}),F),e.insert(m,e.createComponent(t.Show,{get when(){return!y()||c()!==null},get fallback(){return(()=>{var z=Je(),B=z.firstChild;return e.insert(z,e.createComponent(w,{size:"normal"}),B),z})()},get children(){var z=Qe();return e.insert(z,e.createComponent(t.For,{each:Ae,children:(B,J)=>{const se=()=>p(B.role),me=()=>G(B.role),be=()=>!!me()&&me()!==N(B.role),r=t.createMemo(()=>f(B.role));return(()=>{var i=to(),d=i.firstChild,b=d.firstChild,_=b.firstChild,le=_.firstChild,X=le.nextSibling,ce=_.nextSibling,he=b.nextSibling,ge=d.nextSibling;return e.insert(le,()=>B.icon),e.insert(X,()=>B.title),e.insert(ce,e.createComponent(t.Show,{get when(){return be()},get children(){return Xe()}}),null),e.insert(ce,e.createComponent(t.Show,{get when(){return se().working>0||se().waiting>0},get children(){var W=eo();return e.insert(W,(()=>{var ue=e.memo(()=>se().working>0);return()=>ue()?`${se().working} working`:`${se().waiting} waiting`})()),e.effect(()=>e.className(W,`colony-overlay-role-count${se().working>0?" is-working":""}`)),W}}),null),e.insert(he,()=>B.subtitle),e.insert(ge,e.createComponent(Be,{get value(){return me()},get options(){return r()},get disabled(){return x()},get ariaLabel(){return`${B.title} model`},get menuUpward(){return J()>=2},onChange:W=>K(B.role,W)})),e.insert(i,e.createComponent(t.Show,{get when(){return e.memo(()=>!!(be()&&B.role!=="coordinator"))()&&se().working>0},get children(){var W=oo(),ue=W.firstChild,Ce=ue.nextSibling;return Ce.nextSibling,e.insert(W,()=>se().working,Ce),e.insert(W,()=>B.role,null),e.insert(W,()=>se().working===1?"":"s",null),W}}),null),e.effect(()=>e.className(i,`colony-overlay-role-card${be()?" is-dirty":""}`)),i})()}})),z}}),F),e.insert(T,e.createComponent(t.Show,{get when(){return Q()},get fallback(){return no()},get children(){var z=Ke(),B=z.firstChild,J=B.nextSibling;return J.nextSibling,e.insert(z,()=>$().length,B),e.insert(z,()=>$().length===1?"":"s",J),e.insert(z,e.createComponent(t.Show,{get when(){return q()>0},get children(){return` · interrupts ${q()} working member${q()===1?"":"s"}`}}),null),z}})),e.insert(de,e.createComponent(t.Show,{get when(){return Q()},get children(){return e.createComponent(s,{variant:"ghost",size:"small",get disabled(){return x()},onClick:ee,children:"Reset"})}}),null),e.insert(de,e.createComponent(s,{variant:"ghost",size:"small",get disabled(){return x()},onClick:()=>o.onClose(),children:"Close"}),null),e.insert(de,e.createComponent(s,{variant:"contrast",size:"small",get disabled(){return!Q()||x()},onClick:()=>{te()},get children(){return x()?"Applying...":"Apply Changes"}}),null),e.effect(z=>{var B=`colony-overlay-top${o.isBuzzing()?" is-buzzing":""}${o.counts().paused||o.counts().stalled?" is-alert":""}`,J=`colony-overlay-badge${o.isBuzzing()?" is-buzzing":""}`;return B!==z.e&&e.className(A,z.e=B),J!==z.t&&e.className(S,z.t=J),z},{e:void 0,t:void 0}),m}})}var io=e.template("<div class=colony-overlay-error>"),ao=e.template('<div class=colony-onboard-intro><p class=colony-onboard-question>Welcome to Colony! How would you like to configure models for your 4 Colony roles?</p><div class=colony-onboard-mode-cards><button type=button class="colony-onboard-mode-card is-primary"><div class=colony-onboard-option-top><strong>Use Recommended Models</strong><span class=colony-model-select-badge>Recommended</span></div><p class=colony-onboard-mode-desc>Apply tuned defaults for all 4 roles right away:</p><div class=colony-onboard-rec-grid></div></button><button type=button class=colony-onboard-mode-card><div class=colony-onboard-option-top><strong>Pick Manually (4 Questions)</strong></div><p class=colony-onboard-mode-desc>Step through Coordinator, Worker, Verifier, and Monitor one by one with recommended defaults pinned at the top and A–Z model search.</p></button></div><div class=colony-onboard-footer><span>'),so=e.template("<div class=colony-onboard-root>"),co=e.template("<div class=colony-overlay-loading><span>Loading available models..."),uo=e.template("<div class=colony-onboard-step><div class=colony-onboard-step-head><span class=colony-onboard-step-pill>Question <!> of </span><h3>Choose <!> Model</h3><p></p></div><div class=colony-onboard-choices><button type=button><div class=colony-onboard-option-top><strong>★ </strong><span class=colony-model-select-badge>Recommended</span></div><span class=colony-onboard-option-sub></span></button><div><div class=colony-onboard-custom-head><strong>Pick from catalog (A–Z search)</strong><span>Type to filter by provider, model, or variant</span></div></div></div><div class=colony-onboard-footer><div class=colony-onboard-footer-right>"),po=e.template("<div class=colony-onboard-rec-row><span class=colony-onboard-rec-role></span><span class=colony-onboard-rec-spec>");const we=["coordinator","worker","verifier","monitor"];function go(o){const{Button:s,Dialog:a,Loader:w}=o.ctx.ui,[c,k]=t.createSignal(!0),[C,l]=t.createSignal(!1),[y,D]=t.createSignal(null),[x,L]=t.createSignal([]),[U,n]=t.createSignal(-1),[g,R]=t.createSignal({coordinator:xe.coordinator.fallbackSpec,worker:xe.worker.fallbackSpec,verifier:xe.verifier.fallbackSpec,monitor:xe.monitor.fallbackSpec}),u=t.createMemo(()=>Me(x())),h=_e();t.onMount(async()=>{k(!0),D(null);try{const f=await o.loadRoleConfig();if(h())return;const p=f?.models??[];L(p);const $=Me(p,f?.roleModels);R($)}catch(f){if(h())return;D(f instanceof Error?f.message:String(f))}finally{h()||k(!1)}});const M=async f=>{l(!0),D(null);try{const p=await o.onApplyModels(f);if(h())return;if(!p.ok){const $=p.errors.join("; ")||"Failed to apply one or more role models.";D($),o.ctx.toast.show({title:"Could not save all Colony models",description:$,variant:"error"});return}o.ctx.toast.show({title:"Colony role models configured",description:`Coordinator: ${f.coordinator}`,variant:"success"}),o.onComplete()}catch(p){if(h())return;const $=p instanceof Error?p.message:String(p);D($)}finally{h()||l(!1)}},I=t.createMemo(()=>{const f=U();return f>=0&&f<we.length?we[f]:"coordinator"}),N=t.createMemo(()=>{const f=I();return Le(x(),g()[f],u()[f])}),G=(f,p)=>{R($=>({...$,[f]:p}))};return e.createComponent(a,{title:"🐝 Colony Model Setup",size:"large",get children(){var f=so();return e.insert(f,e.createComponent(t.Show,{get when(){return y()},get children(){var p=io();return e.insert(p,y),p}}),null),e.insert(f,e.createComponent(t.Show,{get when(){return!c()},get fallback(){return(()=>{var p=co(),$=p.firstChild;return e.insert(p,e.createComponent(w,{size:"normal"}),$),p})()},get children(){return e.createComponent(t.Show,{get when(){return U()===-1},get fallback(){const p=()=>U(),$=()=>I(),Q=()=>xe[$()],q=()=>u()[$()],K=()=>g()[$()],ee=()=>K()===q();return(()=>{var te=uo(),Z=te.firstChild,m=Z.firstChild,A=m.firstChild,E=A.nextSibling;E.nextSibling;var S=m.nextSibling,V=S.firstChild,v=V.nextSibling;v.nextSibling;var j=S.nextSibling,P=Z.nextSibling,O=P.firstChild,Y=O.firstChild,ne=Y.firstChild;ne.firstChild;var re=Y.nextSibling,H=O.nextSibling;H.firstChild;var oe=P.nextSibling,F=oe.firstChild;return e.insert(m,()=>p()+1,E),e.insert(m,()=>we.length,null),e.insert(S,()=>Q().title,v),e.insert(j,()=>Q().subtitle),O.$$click=()=>G($(),q()),e.insert(ne,q,null),e.insert(re,()=>Q().displayLabel),e.insert(H,e.createComponent(Be,{get value(){return K()},get options(){return N()},get disabled(){return C()},get ariaLabel(){return`${Q().title} model`},onChange:T=>G($(),T)}),null),e.insert(oe,e.createComponent(s,{variant:"ghost",get disabled(){return C()},onClick:()=>n(T=>Math.max(-1,T-1)),children:"Back"}),F),e.insert(F,e.createComponent(s,{variant:"ghost",get disabled(){return C()},onClick:()=>o.onSkip(),children:"Skip for now"}),null),e.insert(F,e.createComponent(t.Show,{get when(){return p()<we.length-1},get fallback(){return e.createComponent(s,{variant:"contrast",get disabled(){return C()},onClick:()=>{M(g())},get children(){return C()?"Saving...":"Save & Finish"}})},get children(){return e.createComponent(s,{variant:"contrast",get disabled(){return C()},onClick:()=>n(T=>T+1),get children(){return["Next (",e.memo(()=>p()+2),"/",e.memo(()=>we.length),")"]}})}}),null),e.effect(T=>{var de=`colony-onboard-option-card${ee()?" is-selected":""}`,z=`colony-onboard-custom-card${ee()?"":" is-selected"}`;return de!==T.e&&e.className(O,T.e=de),z!==T.t&&e.className(H,T.t=z),T},{e:void 0,t:void 0}),te})()},get children(){var p=ao(),$=p.firstChild,Q=$.nextSibling,q=Q.firstChild,K=q.firstChild,ee=K.nextSibling,te=ee.nextSibling,Z=q.nextSibling,m=Q.nextSibling;return m.firstChild,q.$$click=()=>{M(u())},e.insert(te,e.createComponent(t.For,{each:we,children:A=>(()=>{var E=po(),S=E.firstChild,V=S.nextSibling;return e.insert(S,()=>xe[A].title),e.insert(V,()=>u()[A]),E})()})),Z.$$click=()=>n(0),e.insert(m,e.createComponent(s,{variant:"ghost",get disabled(){return C()},onClick:()=>o.onSkip(),children:"Skip for now"}),null),e.effect(A=>{var E=C(),S=C();return E!==A.e&&(q.disabled=A.e=E),S!==A.t&&(Z.disabled=A.t=S),A},{e:void 0,t:void 0}),p}})}}),null),f}})}e.delegateEvents(["click"]);var fo=e.template("<div data-action=colony-board.sidebarShow>"),yo=e.template("<div data-action=colony-board.pillbarShow>"),mo=e.template("<div data-action=colony-board.showWhenIdle>"),bo=e.template("<div data-action=colony-board.composerPill>"),ho=e.template("<div data-action=colony-board.bottomStrip>"),vo=e.template("<div data-action=colony-board.withSidePanel>"),xo=e.template("<div data-action=colony-board.toastEnabled>"),wo=e.template("<div data-action=colony-board.autoSpawnVerifier>"),Co=e.template("<div style=display:flex;gap:8px>"),So=e.template("<div data-action=colony-board.status>"),$o=e.template("<div data-action=colony-board.uninstall>");function ko(o){const{SettingsLayout:s,SettingsSection:a,SettingsRow:w,Switch:c,Button:k}=o.ctx.ui;t.onMount(()=>{!o.target||typeof document>"u"||queueMicrotask(()=>{document.querySelector(`[data-action="${CSS.escape(o.target)}"]`)?.scrollIntoView({block:"start"})})});const C=()=>{const l=o.rpcStatus();if(l.state==="connected"){const y=o.activeColonyCount();return`Connected to local.opencode-colony (${y} colony${y===1?"":"s"} recorded).`}return l.state==="unavailable"?"Server plugin (local.opencode-colony) is not loaded for this workspace.":l.message?`RPC error: ${l.message}`:"Unable to reach local.opencode-colony."};return e.createComponent(s,{title:"Colony Board",get children(){return[e.createComponent(a,{title:"Surfaces",get children(){return[(()=>{var l=fo();return e.insert(l,e.createComponent(w,{title:"Show Colony side tab",description:"Display the Colony Board panel in the session side pane",get children(){return e.createComponent(c,{label:"Show Colony side tab",hideLabel:!0,get checked(){return o.settings().sidebarShow},onChange:y=>o.updateSetting("sidebarShow",y)})}})),l})(),(()=>{var l=yo();return e.insert(l,e.createComponent(w,{title:"Show titlebar status pill",description:"Show live active, waiting, and post counts in the window titlebar",get children(){return e.createComponent(c,{label:"Show titlebar status pill",hideLabel:!0,get checked(){return o.settings().pillbarShow},onChange:y=>o.updateSetting("pillbarShow",y)})}})),l})(),(()=>{var l=mo();return e.insert(l,e.createComponent(w,{title:"Show titlebar pill when idle",description:"Keep a subtle Colony: Idle pill in the titlebar when no colony is active",get children(){return e.createComponent(c,{label:"Show titlebar pill when idle",hideLabel:!0,get checked(){return o.settings().showWhenIdle},onChange:y=>o.updateSetting("showWhenIdle",y)})}})),l})(),(()=>{var l=bo();return e.insert(l,e.createComponent(w,{title:"Show composer pill",description:"Show active handles and verifier status above the message composer",get children(){return e.createComponent(c,{label:"Show composer pill",hideLabel:!0,get checked(){return o.settings().composerPill},onChange:y=>o.updateSetting("composerPill",y)})}})),l})(),(()=>{var l=ho();return e.insert(l,e.createComponent(w,{title:"Show bottom summary strip",description:"Display a compact one-line colony summary bar at the bottom of the window",get children(){return e.createComponent(c,{label:"Show bottom summary strip",hideLabel:!0,get checked(){return o.settings().bottomStrip},onChange:y=>o.updateSetting("bottomStrip",y)})}})),l})(),(()=>{var l=vo();return e.insert(l,e.createComponent(w,{title:"Keep bottom strip when side panel is open",description:"Show the bottom summary strip even while the Colony side panel is visible",get children(){return e.createComponent(c,{label:"Keep bottom strip when side panel is open",hideLabel:!0,get checked(){return o.settings().withSidePanel},onChange:y=>o.updateSetting("withSidePanel",y)})}})),l})()]}}),e.createComponent(a,{title:"Notifications",get children(){var l=xo();return e.insert(l,e.createComponent(w,{title:"Event toasts",description:"Show toast alerts for quota pauses, @verifier PASS/FAIL, @monitor stall nudges, and colony completion",get children(){return e.createComponent(c,{label:"Event toasts",hideLabel:!0,get checked(){return o.settings().toastEnabled},onChange:y=>o.updateSetting("toastEnabled",y)})}})),l}}),e.createComponent(a,{title:"Verification",get children(){var l=wo();return e.insert(l,e.createComponent(w,{title:"Auto-spawn verifier",description:"Automatically spawn or wake @verifier when all worker tracks finish before allowing colony completion",get children(){return e.createComponent(c,{label:"Auto-spawn verifier",hideLabel:!0,get checked(){return o.autoSpawnVerifier?.()??!0},onChange:y=>o.onToggleAutoSpawnVerifier?.(y)})}})),l}}),e.createComponent(a,{title:"Plugin Status & Actions",get children(){var l=So();return e.insert(l,e.createComponent(w,{title:"Colony Runtime",get description(){return C()},get children(){var y=Co();return e.insert(y,e.createComponent(k,{size:"small",variant:"ghost",get onClick(){return o.onRefresh},children:"Refresh"}),null),e.insert(y,(()=>{var D=e.memo(()=>!!o.onOpenSetupWizard);return()=>D()&&e.createComponent(k,{size:"small",variant:"ghost",get onClick(){return o.onOpenSetupWizard},children:"Setup Role Models"})})(),null),e.insert(y,e.createComponent(k,{size:"small",variant:"neutral",get onClick(){return o.onOpenPanel},children:"Open Colony Board"}),null),y}})),l}}),e.memo(()=>e.memo(()=>!!o.onOpenUninstall)()&&e.createComponent(a,{title:"Uninstall",get children(){var l=$o();return e.insert(l,e.createComponent(w,{title:"Uninstall Colony Plugin",description:"Review the full removal checklist and completely remove Colony Runtime config, runtime data, worktrees, build artifacts, and temp files",get children(){return e.createComponent(k,{size:"small",variant:"ghost",get onClick(){return o.onOpenUninstall},children:"Uninstall..."})}})),l}}))]}})}var _o=e.template("<div class=colony-overlay-error>"),Io=e.template("<div class=colony-uninstall-root>"),zo=e.template("<div class=colony-overlay-loading><span>Scanning config, git worktrees, runtime data, and temp files..."),Mo=e.template("<div class=colony-uninstall-section><strong>Errors</strong><ul class=colony-uninstall-list>"),Ao=e.template("<div class=colony-uninstall-section><strong>Final Host Reload Commands</strong><pre class=colony-uninstall-code>"),Eo=e.template("<div class=colony-uninstall-report><div><strong></strong><span> removed · <!> config(s) updated · <!> skipped · <!> error(s)</span></div><div class=colony-uninstall-section><strong>Verification Checklist</strong><div class=colony-uninstall-checks></div></div><div class=colony-uninstall-footer><span>"),Ro=e.template("<div><span></span><div><strong></strong><div class=colony-uninstall-detail>"),Ee=e.template("<li>"),Lo=e.template("<div class=colony-uninstall-plan><p class=colony-uninstall-intro>Confirm what will be removed from this machine. Unchecked categories will be skipped; source code and backups remain untouched.</p><div class=colony-uninstall-categories><div><label class=colony-uninstall-card-head><input type=checkbox><div class=colony-uninstall-card-title><strong>6. Colony GUI Settings Store</strong><span>Reset saved GUI preferences and onboarding state back to defaults.</span></div><span class=colony-uninstall-count>1 store</span></label></div></div><div class=colony-uninstall-preserved><strong>Preserved (Not Removed)</strong><ul></ul></div><div class=colony-uninstall-footer>"),Bo=e.template("<ul class=colony-uninstall-items>"),Po=e.template("<div><label class=colony-uninstall-card-head><input type=checkbox><div class=colony-uninstall-card-title><strong></strong><span></span></div><span class=colony-uninstall-count>"),Oo=e.template("<div class=colony-uninstall-empty>Nothing detected on disk"),Uo=e.template("<li><span class=colony-uninstall-kind></span><code class=colony-uninstall-path></code><span class=colony-uninstall-detail>");function Do(o){return typeof o!="number"||o<=0?"":o<1024?`${o} B`:o<1024*1024?`${(o/1024).toFixed(1)} KB`:`${(o/(1024*1024)).toFixed(1)} MB`}function No(o){const{Button:s,Dialog:a,Loader:w}=o.ctx.ui,[c,k]=t.createSignal(!0),[C,l]=t.createSignal(!1),[y,D]=t.createSignal(null),[x,L]=t.createSignal(null),[U,n]=t.createSignal(null),[g,R]=t.createSignal(!0),[u,h]=t.createSignal({pluginRegistration:!0,gitWorktreesAndBranches:!0,runtimeData:!0,buildArtifacts:!0,tempFiles:!0}),M=_e();t.onMount(async()=>{k(!0),D(null);try{const f=await o.loadPlan();if(M())return;if(L(f),f){const p={...u()};for(const $ of f.categories)p[$.id]=$.defaultChecked;h(p)}}catch(f){if(M())return;D(f instanceof Error?f.message:String(f))}finally{M()||k(!1)}});const I=t.createMemo(()=>{const f=u();return Object.values(f).filter(Boolean).length+(g()?1:0)}),N=f=>{h(p=>({...p,[f]:!p[f]}))},G=async()=>{l(!0),D(null);try{const f=await o.onExecute(u(),x()?.confirmationNonce??"");if(M())return;g()&&o.onResetGuiStore(),n(f),f?.ok?o.ctx.toast.show({title:"Colony plugin uninstalled",description:"Reload or restart OpenCode to finish unloading.",variant:"success"}):f&&o.ctx.toast.show({title:"Uninstall completed with warnings",description:`${f.errors.length} error(s) — check verification checklist.`,variant:"error"})}catch(f){if(M())return;D(f instanceof Error?f.message:String(f))}finally{M()||l(!1)}};return e.createComponent(a,{title:"Uninstall Colony Plugin — Removal Checklist",size:"large",get children(){var f=Io();return e.insert(f,e.createComponent(t.Show,{get when(){return y()},get children(){var p=_o();return e.insert(p,y),p}}),null),e.insert(f,e.createComponent(t.Show,{get when(){return!c()},get fallback(){return(()=>{var p=zo(),$=p.firstChild;return e.insert(p,e.createComponent(w,{size:"normal"}),$),p})()},get children(){return e.createComponent(t.Show,{get when(){return U()===null},get fallback(){const p=()=>U();return(()=>{var $=Eo(),Q=$.firstChild,q=Q.firstChild,K=q.nextSibling,ee=K.firstChild,te=ee.nextSibling,Z=te.nextSibling,m=Z.nextSibling,A=m.nextSibling,E=A.nextSibling;E.nextSibling;var S=Q.nextSibling,V=S.firstChild,v=V.nextSibling,j=S.nextSibling;return j.firstChild,e.insert(q,()=>p().ok?"All selected Colony items removed and verified":"Uninstall completed with remaining items"),e.insert(K,()=>p().removed.length,ee),e.insert(K,()=>p().edited.length,te),e.insert(K,()=>p().skipped.length,m),e.insert(K,()=>p().errors.length,E),e.insert(v,e.createComponent(t.For,{get each(){return p().verification},children:P=>(()=>{var O=Ro(),Y=O.firstChild,ne=Y.nextSibling,re=ne.firstChild,H=re.nextSibling;return e.insert(Y,()=>P.passed?"✓":"✗"),e.insert(re,()=>P.label),e.insert(H,()=>P.detail),e.effect(()=>e.className(O,`colony-uninstall-check-row${P.passed?" is-pass":" is-fail"}`)),O})()})),e.insert($,e.createComponent(t.Show,{get when(){return p().errors.length>0},get children(){var P=Mo(),O=P.firstChild,Y=O.nextSibling;return e.insert(Y,e.createComponent(t.For,{get each(){return p().errors},children:ne=>(()=>{var re=Ee();return e.insert(re,ne),re})()})),P}}),j),e.insert($,e.createComponent(t.Show,{get when(){return p().nextSteps.length>0},get children(){var P=Ao(),O=P.firstChild,Y=O.nextSibling;return e.insert(Y,()=>p().nextSteps.join(`
`)),P}}),j),e.insert(j,e.createComponent(s,{variant:"contrast",onClick:()=>o.onClose(),children:"Close"}),null),e.effect(()=>e.className(Q,`colony-uninstall-banner${p().ok?" is-ok":" is-warn"}`)),$})()},get children(){return e.createComponent(t.Show,{get when(){return x()},children:p=>(()=>{var $=Lo(),Q=$.firstChild,q=Q.nextSibling,K=q.firstChild,ee=K.firstChild,te=ee.firstChild,Z=q.nextSibling,m=Z.firstChild,A=m.nextSibling,E=Z.nextSibling;return e.insert(q,e.createComponent(t.For,{get each(){return p().categories},children:S=>{const V=()=>u()[S.id];return(()=>{var v=Po(),j=v.firstChild,P=j.firstChild,O=P.nextSibling,Y=O.firstChild,ne=Y.nextSibling,re=O.nextSibling;return P.addEventListener("change",()=>N(S.id)),e.insert(Y,()=>S.title),e.insert(ne,()=>S.description),e.insert(re,(()=>{var H=e.memo(()=>S.items.length===0);return()=>H()?"Clean":`${S.items.length} item${S.items.length===1?"":"s"}`})()),e.insert(v,e.createComponent(t.Show,{get when(){return S.items.length>0},get fallback(){return Oo()},get children(){var H=Bo();return e.insert(H,e.createComponent(t.For,{get each(){return S.items},children:oe=>(()=>{var F=Uo(),T=F.firstChild,de=T.nextSibling,z=de.nextSibling;return e.insert(T,()=>oe.kind),e.insert(de,()=>oe.path),e.insert(z,()=>oe.detail,null),e.insert(z,(()=>{var B=e.memo(()=>!!oe.sizeBytes);return()=>B()?` (${Do(oe.sizeBytes)})`:""})(),null),F})()})),H}}),null),e.effect(H=>{var oe=`colony-uninstall-card${V()?" is-checked":""}`,F=C();return oe!==H.e&&e.className(v,H.e=oe),F!==H.t&&(P.disabled=H.t=F),H},{e:void 0,t:void 0}),e.effect(()=>P.checked=V()),v})()}}),K),te.addEventListener("change",()=>R(S=>!S)),e.insert(A,e.createComponent(t.For,{get each(){return p().preserved},children:S=>(()=>{var V=Ee();return e.insert(V,S),V})()})),e.insert(E,e.createComponent(s,{variant:"ghost",get disabled(){return C()},onClick:()=>o.onClose(),children:"Cancel"}),null),e.insert(E,e.createComponent(s,{variant:"contrast",get disabled(){return C()||I()===0},onClick:()=>{G()},get children(){return C()?"Removing...":"Confirm & Remove Selected Items"}}),null),e.effect(S=>{var V=`colony-uninstall-card${g()?" is-checked":""}`,v=C();return V!==S.e&&e.className(K,S.e=V),v!==S.t&&(te.disabled=S.t=v),S},{e:void 0,t:void 0}),e.effect(()=>te.checked=g()),$})()})}})}}),null),f}})}const ke="colony-board",Re=ye.Schema.Struct({sidebarShow:ye.Schema.Boolean,pillbarShow:ye.Schema.Boolean,showWhenIdle:ye.Schema.Boolean,composerPill:ye.Schema.Boolean,bottomStrip:ye.Schema.Boolean,withSidePanel:ye.Schema.Boolean,toastEnabled:ye.Schema.Boolean,onboardingComplete:ye.Schema.Boolean}),Se={sidebarShow:!0,pillbarShow:!0,showWhenIdle:!0,composerPill:!0,bottomStrip:!1,withSidePanel:!1,toastEnabled:!0,onboardingComplete:!1};function jo(o,s,a){return o!==s?!1:(a(),!0)}function $e(o){if(!o)return"";const s=o.posts.length>0?String(o.posts[o.posts.length-1]?.id??""):"",a=o.members.map(c=>[c.handle,c.state,c.trackStatus??"",c.model??"",c.variant??"",c.pausedQuota??c.paused_quota?"1":"0",[...c.ownedGlobs??[]].sort().join(",")].join(":")).join("|"),w=o.locks.map(c=>`${c.glob}:${c.owner}:${c.acquiredAt??""}`).join("|");return[o.colonyId,o.title,o.status,o.boardUrl??"",o.stalled?"1":"0",o.verifierStatus??"",String(o.posts.length),s,a,w].join("\0")}function Vo(o){return(Array.isArray(o)?o:o&&typeof o=="object"&&Array.isArray(o.colonies)?o.colonies:[]).map(a=>({id:String(a.id??""),title:String(a.title??a.id??"Colony"),status:String(a.status??"running"),activeCount:typeof a.activeCount=="number"?a.activeCount:void 0,waitingCount:typeof a.waitingCount=="number"?a.waitingCount:void 0,postCount:typeof a.postCount=="number"?a.postCount:typeof a.post_count=="number"?a.post_count:void 0,updatedAt:a.updatedAt??(typeof a.updated_at=="number"?new Date(a.updated_at).toISOString():void 0)}))}function Fo(o){if(!o||typeof o!="object")return null;const s=o;if(typeof s.colonyId=="string"&&Array.isArray(s.posts))return s;const a=s.colony;if(!a||typeof a!="object")return null;const w=Array.isArray(s.members)?s.members:[],c=Array.isArray(s.board_posts)?s.board_posts:Array.isArray(s.posts)?s.posts:[],k=Array.isArray(s.file_locks)?s.file_locks:Array.isArray(s.locks)?s.locks:[],C=w.map(n=>({handle:String(n.handle??n.name??""),role:typeof n.role=="string"?n.role:void 0,state:String(n.state??"waiting"),model:typeof n.model=="string"?n.model:void 0,variant:typeof n.variant=="string"?n.variant:void 0,trackStatus:typeof n.track_status=="string"?n.track_status:n.trackStatus,pausedQuota:!!n.paused_quota,paused_quota:!!n.paused_quota,ownedGlobs:Array.isArray(n.owned_globs)?n.owned_globs:Array.isArray(n.ownedGlobs)?n.ownedGlobs:[],sessionId:typeof n.session_id=="string"?n.session_id:n.sessionId,session_id:typeof n.session_id=="string"?n.session_id:n.sessionId})),l=c.map(n=>({id:n.seq??n.id??0,seq:typeof n.seq=="number"?n.seq:void 0,author:String(n.author??""),body:String(n.body??""),createdAt:typeof n.created_at=="number"?new Date(n.created_at).toISOString():n.createdAt,created_at:typeof n.created_at=="number"?new Date(n.created_at).toISOString():n.created_at,mentions:Array.isArray(n.mentions)?n.mentions:[]})),y=k.map(n=>({glob:String(n.glob_pattern??n.glob??""),owner:String(n.owner_handle??n.owner??""),acquiredAt:typeof n.claimed_at=="number"?new Date(n.claimed_at).toISOString():n.acquiredAt})),D=w.some(n=>!!n.paused_quota),x=[...l].reverse().find(n=>n.author.replace(/^@/,"").toLowerCase()==="verifier"),L=x?/\bFAIL\b/i.test(x.body)?"FAIL":/\bPASS\b/i.test(x.body)?"PASS":void 0:void 0,U=[];for(const n of l)if(n.mentions&&n.mentions.length>0)for(const g of n.mentions)U.push({from:n.author,to:g.startsWith("@")?g:`@${g}`,summary:n.body.slice(0,80),at:n.createdAt});return{colonyId:String(a.id??""),title:String(a.title??a.id??"Colony"),status:String(a.status??"running"),boardUrl:typeof s.boardUrl=="string"?s.boardUrl:void 0,pausedQuota:D,paused_quota:D,stalled:!!s.stalled,verifierStatus:L,members:C,posts:l,locks:y,handoffs:U}}var qo=e.template("<span>"),To=e.template("<div class=colony-gui-bottom-strip style=cursor:pointer><span>Colony: <!> · <!> active · <!> waiting · <!> posts"),Wo=e.template("<div style=padding:12px>Loading Colony Board...");const Go=t.lazy(()=>Promise.resolve().then(()=>rt)),Qo=[{id:ke,title:"Colony Board",description:"Configure Colony Board side tab, pills, bottom strip, and event toasts",keywords:"colony board agents coordinator verifier"},{id:"colony-board.sidebarShow",title:"Show Colony side tab",description:"Display the Colony Board panel in the session side pane",keywords:"colony sidebar panel tab"},{id:"colony-board.pillbarShow",title:"Show titlebar status pill",description:"Show live active, waiting, and post counts in the window titlebar",keywords:"colony titlebar pill status"},{id:"colony-board.showWhenIdle",title:"Show titlebar pill when idle",description:"Keep a subtle Colony: Idle pill in the titlebar when no colony is active",keywords:"colony titlebar idle"},{id:"colony-board.composerPill",title:"Show composer pill",description:"Show active handles and verifier status above the message composer",keywords:"colony composer pill"},{id:"colony-board.bottomStrip",title:"Show bottom summary strip",description:"Display a compact one-line colony summary bar at the bottom of the window",keywords:"colony bottom strip status bar"},{id:"colony-board.withSidePanel",title:"Keep bottom strip when side panel is open",description:"Show the bottom summary strip even while the Colony side panel is visible",keywords:"colony bottom strip side panel"},{id:"colony-board.toastEnabled",title:"Event toasts",description:"Show toast alerts for quota pauses, @verifier PASS/FAIL, @monitor stall nudges, and colony completion",keywords:"colony toast notifications"},{id:"colony-board.autoSpawnVerifier",title:"Auto-spawn verifier",description:"Automatically spawn or wake @verifier when all worker tracks finish",keywords:"colony verifier auto spawn gate verification"},{id:"colony-board.status",title:"Setup Role Models",description:"Choose recommended or custom models for Coordinator, Worker, Verifier, and Monitor",keywords:"colony models onboarding wizard setup"},{id:"colony-board.uninstall",title:"Uninstall Colony Plugin",description:"Review removal checklist and completely uninstall Colony Runtime",keywords:"colony uninstall remove cleanup reset"}],Ko=`
[data-component="session-activity-chips"],
[data-slot="session-activity-chip"] {
  display: none !important;
}
`,Yo=ie.Plugin.define({stores:{settings:ie.Store.global(Re,Se)},setup(o){const s=o.stores?.settings??o.storage.store("colony.settings",{schema:Re,initial:Se}),a=()=>s.value??Se,w=(r,i)=>{s.set({...a(),[r]:i})},c=(r,i)=>{try{return o.add(r,i)}catch(d){return console.warn("[opencode-colony] OpenCode did not accept a GUI item:",d),()=>{}}};c(ie.Style,Pe);const[k,C]=t.createSignal([]),[l,y]=t.createSignal(null),[D,x]=t.createSignal(null),[L,U]=t.createSignal(null),[n,g]=t.createSignal(null),[R,u]=t.createSignal(""),[h,M]=t.createSignal(void 0),[I,N]=t.createSignal({state:"connected"}),[G,f]=t.createSignal(!0);let p=!1,$="",Q=!1,q="",K=null,ee=0,te=null,Z=$e(null);const m=new Map,A=()=>o.sessions.current()?.id??null,E=()=>n()!==null,S=()=>o.sessions.current()?.location?.directory??h(),V=(r,i)=>{r&&m.set(r,i||"*");const d=o.sessions.current();if(d)try{o.layout.hide(`${o.id}:colony`,d)}catch{}g(null),U(null),Z=$e(null),y(null),x(null),u("")},v=()=>o.client.rpc(ze),j=(r=8e3)=>{const i=o.sessions.current()?.location??(h()?{directory:h()}:void 0),d=AbortSignal.timeout(r);return i?{location:i,signal:d}:{signal:d}},P=r=>{if(!a().toastEnabled)return;const i=!!(r.pausedQuota??r.paused_quota);i&&!p&&o.toast.show({title:"Colony paused on quota",description:r.title||r.colonyId,variant:"error"}),p=i;const d=(r.verifierStatus??"").toUpperCase();(d==="PASS"||d==="FAIL")&&d!==$&&o.toast.show({title:`@verifier ${d}`,description:r.title||r.colonyId,variant:d==="PASS"?"success":"error"}),$=d;const b=[...r.posts].reverse().find(_=>_.author.replace(/^@/,"").toLowerCase()==="monitor");r.stalled&&!Q?o.toast.show({title:"@monitor stall nudge",description:b?.body??"Colony appears stalled"}):b&&b.id!==K&&K!==null&&o.toast.show({title:"@monitor stall nudge",description:b.body}),Q=!!r.stalled,b&&(K=b.id),r.status==="completed"&&q!==r.colonyId&&(q=r.colonyId,o.toast.show({title:"Colony completed",description:r.title||r.colonyId,variant:"success"}))},O=async()=>{const r=++ee;try{const i=v(),d=j(),b=await i.listColonies({},d);if(r!==ee)return;const _=Vo(b);C(_);const le=l();le&&!_.some(ve=>ve.id===le)&&(y(null),x(null));const X=A(),ce=X?D():null,he=!!X&&!ce,ge=await i.getColonySnapshot(ce?{colonyId:ce}:X?{sessionId:X}:{},d);if(r!==ee)return;ge&&typeof ge=="object"&&typeof ge.boardUrl=="string"&&ge.boardUrl&&u(ge.boardUrl);const W=Fo(ge),ue=X?m.get(X):void 0;if(he&&W&&ue&&(ue==="*"||ue===W.colonyId)&&W.status!=="running")return;const Ce=$e(W);Ce!==Z&&(Z=Ce,U(W)),he&&W&&(X&&ue&&m.delete(X),g(W.colonyId)),I().state!=="connected"&&(N({state:"connected"}),H()),i.getRoleConfig(ce?{colonyId:ce}:X?{sessionId:X}:{},d).then(ve=>{jo(r,ee,()=>{const Ie=ve&&typeof ve=="object"&&"output"in ve?ve.output:ve;typeof Ie?.autoSpawnVerifier=="boolean"&&f(Ie.autoSpawnVerifier)})}).catch(()=>{}),W&&P(W)}catch(i){if(r!==ee)return;const b=typeof i=="object"&&i!==null&&"type"in i&&i.type==="rpc.unavailable"?{state:"unavailable"}:{state:"error",message:i instanceof Error?i.message:String(i)},_=I();_.state===b.state&&(b.state!=="error"||_.message===b.message)||N(b)}};t.createEffect(()=>{S();const r=A();o.sessions.current()?.pending,l(),r!==te&&(te=r,x(null),y(null),U(null),Z=$e(null),g(null),u(""),C([])),O()});let Y=null,ne;const re=()=>{if(Y!==o.client){ne?.abort(),Y=o.client,ne=new AbortController;try{o.client.rpc(ze).events.on("changed",r=>{if(r&&typeof r=="object"&&r.reason==="session_exited"){const i=r.handle,d=r.colonyId,b=A();if(!i||i===b){V(b,d);return}}O()},{signal:ne.signal})}catch{}}};function H(){try{ne?.abort(),Y=null,re()}catch{}}re(),t.createEffect(()=>{try{const r=o.servers;if(!r)return;const d=r.list().map(_=>r.get(_)).find(_=>_?.builtin)?.data;if(!d||typeof d.on!="function")return;const b=d.on("session.tool.success",()=>{O()});t.onCleanup(()=>b())}catch{}});const oe=setInterval(()=>{re(),O()},2e3);t.onCleanup(()=>{ne?.abort(),clearInterval(oe)});const F=t.createMemo(()=>{const r=L();if(!r)return{active:0,waiting:0,posts:0,paused:!1,stalled:!1};let i=0,d=0;for(const b of r.members){const _=b.state.toLowerCase();_==="working"||_==="active"?i++:(_==="waiting"||_==="idle")&&d++}return{active:i,waiting:d,posts:r.posts.length,paused:!!(r.pausedQuota??r.paused_quota),stalled:!!r.stalled}}),T=(r=!1)=>{if(!a().sidebarShow){o.toast.show({title:"Colony side tab is disabled in Colony Board settings."});return}const i=o.sessions.current();if(!i){o.toast.show({title:"Open a session first to view the Colony Board."});return}const d=`${o.id}:colony`;if(r&&o.layout.state(d,i)==="visible"){o.layout.hide(d,i);return}o.layout.open(d,i)},de=()=>{o.layout.settings(ke)},z=t.createMemo(()=>{const r=L(),i=F();return!!(r&&(i.active>0||r.status==="running"&&r.members.some(d=>d.state.toLowerCase()==="working")))});c(ie.Style,()=>z()?Ko:void 0);const B=()=>{o.dialogs.open(r=>e.createComponent(go,{ctx:o,loadRoleConfig:async()=>{const i=l(),d=o.sessions.current()?.id;return await v().getRoleConfig(i?{colonyId:i}:d?{sessionId:d}:{},j())},onApplyModels:async i=>{const d=[],b=l(),_=o.sessions.current()?.id;for(const le of["coordinator","worker","verifier","monitor"]){const X=i[le];if(!X)continue;const ce=await v().setRoleModel({role:le,model:X,...b?{colonyId:b}:{},..._?{sessionId:_}:{}},j());ce?.ok||d.push(`${le}: ${ce?.error??"failed"}`)}return O(),{ok:d.length===0,errors:d}},onComplete:()=>{w("onboardingComplete",!0),r.close()},onSkip:()=>{w("onboardingComplete",!0),r.close()}}))},J=async()=>{const r=A();if(!r)return;const i=n()??L()?.colonyId??"";try{await v().completeColony({colonyId:i,exitSession:!0,callerSessionId:r,sessionId:r,summary:"Exited Colony mode"},j())}catch{}V(r,i),o.toast.show({title:"Exited Colony mode",description:"Colony UI removed for this session. Back to the original composer."})},se=()=>{o.dialogs.open(r=>e.createComponent(lo,{ctx:o,snapshot:L,counts:F,isBuzzing:z,loadRoleConfig:async()=>{const i=l(),d=o.sessions.current()?.id;return await v().getRoleConfig(i?{colonyId:i}:d?{sessionId:d}:{},j())},onSetRoleModel:async(i,d)=>{const b=l(),_=o.sessions.current()?.id,le=await v().setRoleModel({role:i,model:d,...b?{colonyId:b}:{},..._?{sessionId:_}:{}},j());return O(),le},onOpenBoard:()=>T(!1),onOpenSetupWizard:()=>{r.close(),B()},onExitColonyMode:J,onClose:()=>r.close()}))},me=()=>{o.dialogs.open(r=>e.createComponent(No,{ctx:o,loadPlan:async()=>await v().previewUninstall({},j(3e4)),onExecute:async(i,d)=>await v().executeUninstall({categories:i,confirmationNonce:d},j(12e4)),onResetGuiStore:()=>{s.set(Se)},onClose:()=>r.close()}))};c(ie.SettingsPage,()=>({id:ke,title:"Colony Board",icon:"dot-grid",entries:Qo,render:({target:r})=>e.createComponent(ko,{ctx:o,settings:a,updateSetting:w,rpcStatus:I,activeColonyCount:()=>k().length,autoSpawnVerifier:G,onToggleAutoSpawnVerifier:async i=>{const d=G();f(i);try{const b=await v().setAutoSpawnVerifier({enabled:i},j()),_=b&&typeof b=="object"&&"output"in b?b.output:b;typeof _?.autoSpawnVerifier=="boolean"&&f(_.autoSpawnVerifier)}catch(b){f(d),o.toast.show({title:"Failed to update Auto-spawn verifier",description:b instanceof Error?b.message:String(b),variant:"error"})}},onOpenPanel:()=>T(!1),onOpenSetupWizard:B,onOpenUninstall:me,onRefresh:()=>{O()},target:r})})),c(ie.TitlebarItem,()=>{if(!E()||!a().pillbarShow)return;const r=L(),i=o.sessions.current(),d=i?o.layout.state(`${o.id}:colony`,i)==="visible":!1,b=F(),_=b.paused||b.stalled?" ⚠":"";return{id:"colony-open",label:z()?`🐝 Colony: Buzzing (${b.active} active · ${b.posts} posts)${_}`:r?`🐝 Colony: Dozing (${b.posts} posts)${_}`:"🐝 Colony: Dozing",title:b.paused?"Colony paused on quota — click to open Colony Board":b.stalled?"Colony stalled — click to open Colony Board":"Open Colony Board",pressed:d,run:()=>T(!0)}}),c(ie.ComposerPill,{id:"colony-composer-pill",show(r){if(r.session.directory&&M(r.session.directory),!E()||!a().composerPill)return;const i=L(),d=F(),b=(i?.verifierStatus??"").toUpperCase();let _;return d.paused||b==="FAIL"?_="danger":d.stalled&&(_="warning"),{label:z()?"🐝 Colony: Buzzing":"🐝 Colony: Dozing",..._?{tone:_}:{},title:"Click to configure Colony role models or open Board",run:()=>se()}}}),c(ie.Slot,{at:"window.bottom",render:()=>{const r=()=>{if(!E()||!a().bottomStrip)return!1;const i=o.sessions.current();return!(i?o.layout.state(`${o.id}:colony`,i)==="visible":!1)||a().withSidePanel};return e.createComponent(t.Show,{get when(){return r()},get children(){var i=To(),d=i.firstChild,b=d.firstChild,_=b.nextSibling,le=_.nextSibling,X=le.nextSibling,ce=X.nextSibling,he=ce.nextSibling,ge=he.nextSibling,W=ge.nextSibling;return W.nextSibling,i.$$click=()=>T(!0),e.insert(d,()=>L()?.title??"Idle",_),e.insert(d,()=>F().active,X),e.insert(d,()=>F().waiting,he),e.insert(d,()=>F().posts,W),e.insert(i,e.createComponent(t.Show,{get when(){return F().paused||F().stalled},get children(){var ue=qo();return e.insert(ue,()=>F().paused?"Paused on quota":"Stalled"),ue}}),null),i}})}}),c(ie.MenuItem,()=>{if(!E())return;const r=o.sessions.current();return{menu:"session.panel",id:"open-colony",title:"Colony",icon:"dot-grid",description:"Open live Colony Board",opened:r?o.layout.state(`${o.id}:colony`,r)!=="closed":!1,run:()=>T(!1)}}),c(ie.Command,()=>({id:"open",title:"Open Colony Board",description:"Open the live Antigravity-style Colony Board side panel",group:"Colony",section:"navigation",bind:"mod+shift+s",slash:{name:"colony-board"},run:()=>T(!1)})),c(ie.Command,()=>({id:"settings",title:"Colony Board Settings",description:"Configure Colony Board surfaces and notifications",group:"Colony",section:"general",run:()=>de()})),c(ie.Command,()=>({id:"setup-models",title:"Colony Model Setup Wizard",description:"Choose recommended or manual models for Colony roles",group:"Colony",section:"model",run:()=>B()})),c(ie.Command,()=>({id:"exit-session",title:"Exit Colony Mode (Current Session)",description:"Stop active colony and remove all Colony UI from the current session",group:"Colony",section:"general",run:()=>{J()}})),c(ie.Command,()=>({id:"uninstall",title:"Uninstall Colony Plugin",description:"Open the Colony removal checklist and completely uninstall Colony Runtime",group:"Colony",section:"general",run:()=>me()}));const be={id:"colony",title:"Colony",pinned:!1};c(ie.Panel,{id:"board",region:"side",width:480,mobile:{title:"Colony",order:50,kind:"tab",cached:!0},list(){return E()&&a().sidebarShow?[be]:[]},render(r){return r.session.directory&&M(r.session.directory),e.createComponent(t.Suspense,{get fallback(){return Wo()},get children(){return e.createComponent(Go,{ctx:o,snapshot:L,boardUrl:R,colonies:k,selectedColonyId:l,sessionId:()=>r.session.id,onSelectColony:i=>{x(i),y(i)},onRefresh:()=>{O()},onOpenSettings:de,rpcError:()=>{const i=I();if(i.state==="unavailable")return"Server plugin (local.opencode-colony) is not loaded for this workspace.";if(i.state==="error")return i.message},onCompleteColony:async i=>{await v().completeColony({colonyId:i,callerSessionId:r.session.id},j()),await O()},onExitColonyMode:J,get server(){return r.session.server}})}})}})}});e.delegateEvents(["click"]);var Ho=e.template('<div style="padding:12px 16px;display:flex;flex-direction:column;gap:12px"><div>Mark colony <strong></strong> as completed?</div><div style=display:flex;justify-content:flex-end;gap:8px>'),Zo=e.template('<div style="padding:12px 16px;display:flex;flex-direction:column;gap:12px"><div>Stop all active workers, release file locks, restore the original composer, and remove all Colony UI from this session?</div><div style=display:flex;justify-content:flex-end;gap:8px>'),Jo=e.template("<option>"),Xo=e.template('<iframe class=colony-gui-iframe title="Colony Board">'),et=e.template("<div class=colony-gui-panel><div class=colony-gui-header><select class=colony-gui-select>"),ot=e.template("<option> (<!>)"),tt=e.template("<div class=colony-gui-empty>");function nt(o){const{Button:s,Dialog:a}=o.ctx.ui,[w,c]=t.createSignal(0);let k;const C=t.createMemo(()=>o.snapshot()?.boardUrl||o.boardUrl?.()||""),l=t.createMemo(()=>o.selectedColonyId()??o.snapshot()?.colonyId??""),y=t.createMemo(()=>{const n=C();if(!n)return"";const g=l(),R=o.sessionId?.()??"",u=w();try{const h=new URL(n);return g&&h.searchParams.set("colonyId",g),R&&h.searchParams.set("conversationId",R),u>0&&h.searchParams.set("_r",String(u)),h.toString()}catch{return n}}),D=t.createMemo(()=>{const n=y();if(!n)return"";try{return new URL(n).origin}catch{return""}}),x=()=>{const n=k?.contentWindow,g=D();if(!n||!g)return;const R=o.ctx.appearance.mode(),u=typeof document<"u"?getComputedStyle(document.documentElement):null,h=N=>u?.getPropertyValue(N).trim()||"",M={},I=[["--background","--background-base"],["--card","--surface-raised-base"],["--secondary","--surface-base-hover"],["--foreground","--text-strong"],["--secondary-foreground","--text-base"],["--muted-foreground","--text-weak"],["--border","--border-weak-base"],["--card-border","--border-weak-base"],["--primary","--text-interactive-base"],["--sw-success","--icon-success-base"],["--sw-warning","--icon-warning-base"],["--sw-error","--icon-critical-base"],["--font-family","--font-family-sans"],["--editor-font-family","--font-family-mono"]];for(const[N,G]of I){const f=h(G);f&&(M[N]=f)}n.postMessage({type:"colony:theme",mode:R,tokens:M},g)};if(t.createEffect(()=>{o.ctx.appearance.mode(),x()}),typeof window<"u"){const n=g=>{if(g.source!==k?.contentWindow)return;const R=D();if(R&&g.origin!==R)return;const u=g.data;if(u?.type==="colony:open_session"&&typeof u.sessionID=="string"&&u.sessionID){const h=o.server,M=typeof h=="string"?h:h?.id??o.ctx.sessions.current()?.server.id;if(!M){o.ctx.toast.show({title:"No server context for member session"});return}o.ctx.tabs.open({server:M,id:u.sessionID},{focus:!0})}};window.addEventListener("message",n),t.onCleanup(()=>window.removeEventListener("message",n))}const L=()=>{const n=o.snapshot();n&&o.ctx.dialogs.open(g=>e.createComponent(a,{title:"Complete Colony?",get children(){var R=Ho(),u=R.firstChild,h=u.firstChild,M=h.nextSibling,I=u.nextSibling;return e.insert(M,()=>n.title||n.colonyId),e.insert(I,e.createComponent(s,{variant:"ghost",onClick:()=>g.close(),children:"Cancel"}),null),e.insert(I,e.createComponent(s,{variant:"danger",onClick:async()=>{try{await o.onCompleteColony(n.colonyId),g.close()}catch(N){o.ctx.toast.show({title:"Failed to complete colony",description:N instanceof Error?N.message:String(N),variant:"error"})}},children:"Complete Colony"}),null),R}}))},U=()=>{if(o.onExitColonyMode){if(o.snapshot()?.status!=="running"){o.onExitColonyMode();return}o.ctx.dialogs.open(n=>e.createComponent(a,{title:"Stop & Exit Colony Mode?",get children(){var g=Zo(),R=g.firstChild,u=R.nextSibling;return e.insert(u,e.createComponent(s,{variant:"ghost",onClick:()=>n.close(),children:"Cancel"}),null),e.insert(u,e.createComponent(s,{variant:"danger",onClick:async()=>{try{await o.onExitColonyMode?.(),n.close()}catch(h){o.ctx.toast.show({title:"Failed to exit Colony mode",description:h instanceof Error?h.message:String(h),variant:"error"})}},children:"Stop & Exit"}),null),g}}))}};return(()=>{var n=et(),g=n.firstChild,R=g.firstChild;return R.addEventListener("change",u=>o.onSelectColony(u.currentTarget.value)),e.insert(R,e.createComponent(t.Show,{get when(){return o.colonies().length===0},get children(){var u=Jo();return e.insert(u,()=>o.snapshot()?.title??"No active colony"),e.effect(()=>u.value=o.snapshot()?.colonyId??""),u}}),null),e.insert(R,e.createComponent(t.For,{get each(){return o.colonies()},children:u=>(()=>{var h=ot(),M=h.firstChild,I=M.nextSibling;return I.nextSibling,e.insert(h,()=>u.title||u.id,M),e.insert(h,()=>u.status,I),e.effect(()=>h.value=u.id),h})()}),null),e.insert(g,e.createComponent(s,{size:"small",variant:"ghost",onClick:()=>{o.onRefresh(),c(u=>u+1)},children:"Refresh"}),null),e.insert(g,e.createComponent(t.Show,{get when(){return o.snapshot()?.status==="running"},get children(){return e.createComponent(s,{size:"small",variant:"neutral",onClick:L,children:"Complete"})}}),null),e.insert(g,e.createComponent(t.Show,{get when(){return o.onExitColonyMode},get children(){return e.createComponent(s,{size:"small",variant:"danger",onClick:U,children:"Exit Colony"})}}),null),e.insert(g,e.createComponent(t.Show,{get when(){return o.onOpenSettings},get children(){return e.createComponent(s,{size:"small",variant:"ghost",onClick:()=>o.onOpenSettings?.(),children:"Settings"})}}),null),e.insert(n,e.createComponent(t.Show,{get when(){return y()},get fallback(){return(()=>{var u=tt();return e.insert(u,()=>o.rpcError?.()??"No colony active in this workspace. Run /colony <task> to start one."),u})()},get children(){var u=Xo();return u.addEventListener("load",()=>x()),e.use(h=>{k=h},u),e.effect(()=>e.setAttribute(u,"src",y())),u}}),null),e.effect(()=>R.value=l()),n})()}const rt=Object.freeze(Object.defineProperty({__proto__:null,default:nt},Symbol.toStringTag,{value:"Module"}));exports.default=Yo;
