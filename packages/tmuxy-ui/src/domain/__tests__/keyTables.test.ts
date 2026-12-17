import { describe, it, expect } from 'vitest';
import { clientKeyFor, splitTableSwitch } from '../keyTables';

describe('splitTableSwitch', () => {
  it('reads a binding that only enters a table as nothing to send', () => {
    expect(splitTableSwitch('switch-client -T pane')).toEqual({ command: '', table: 'pane' });
    expect(splitTableSwitch('switchc -T tab')).toEqual({ command: '', table: 'tab' });
  });

  it('keeps the rest of a sticky binding and the table it re-enters', () => {
    expect(splitTableSwitch('kill-pane \\; switch-client -T pane')).toEqual({
      command: 'kill-pane',
      table: 'pane',
    });
    expect(
      splitTableSwitch('split-window -v -c "#{pane_current_path}" \\; switch-client -T pane'),
    ).toEqual({ command: 'split-window -v -c "#{pane_current_path}"', table: 'pane' });
  });

  it('reads root as leaving every table, and no switch as naming none', () => {
    expect(splitTableSwitch('next-window \\; switch-client -T root')).toEqual({
      command: 'next-window',
      table: null,
    });
    expect(splitTableSwitch('resize-pane -Z')).toEqual({
      command: 'resize-pane -Z',
      table: undefined,
    });
  });
});

describe('clientKeyFor', () => {
  it('answers the keys the client has always taken, bound in tmux or not', () => {
    expect(clientKeyFor('prefix', 's', true)).toBe('core.session.picker');
    expect(clientKeyFor('prefix', 'S', false)).toBe('core.sidebar.right.toggle');
    expect(clientKeyFor('prefix', 'w', false)).toBe('core.overview.toggle');
    expect(clientKeyFor('tab', 'o', true)).toBe('core.overview.toggle');
  });

  it('answers the palette keys only while nothing is bound on them', () => {
    expect(clientKeyFor('prefix', 'P', false)).toBe('core.palette.open');
    expect(clientKeyFor('prefix', 'g', false)).toBe('core.palette.go-to');
    expect(clientKeyFor('prefix', 'P', true)).toBeUndefined();
    expect(clientKeyFor('prefix', 'g', true)).toBeUndefined();
  });

  it('opens the tree on T unless tmux owns it, and leaves PANE s/S alone', () => {
    expect(clientKeyFor('prefix', 'T', false)).toBe('core.sidebar.left.toggle');
    expect(clientKeyFor('prefix', 'T', true)).toBeUndefined();
    expect(clientKeyFor('pane', 's', true)).toBeUndefined();
    expect(clientKeyFor('pane', 'S', true)).toBeUndefined();
  });

  it('has nothing for a key or a table the client does not answer', () => {
    expect(clientKeyFor('prefix', 'x', false)).toBeUndefined();
    expect(clientKeyFor('pane', 'P', false)).toBeUndefined();
  });
});
