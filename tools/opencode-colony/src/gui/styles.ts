export const COLONY_GUI_STYLES = `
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
`;
