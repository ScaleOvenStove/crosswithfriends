import {act, createRef} from 'react';
import {createRoot} from 'react-dom/client';
import Upload from '../Upload';

window.IS_REACT_ACT_ENVIRONMENT = true;

const puzzle = (info) => ({
  grid: [['A']],
  info: {type: 'Mini Puzzle', author: 'Alexander Liebeskind', description: '', ...info},
  clues: {across: {}, down: {}},
});

describe('Upload NYT title check', () => {
  let container;
  let root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const open = (info) => {
    const ref = createRef();
    act(() => root.render(<Upload ref={ref} />));
    act(() => ref.current.success(puzzle(info)));
    return container.querySelector('#upload-title');
  };

  const type = (input, text) => {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, text);
      input.dispatchEvent(new Event('input', {bubbles: true}));
    });
  };

  it('pre-fills the prefix and asks the uploader to keep it', () => {
    const input = open({title: 'Monday, December 28, 2026', copyright: '© 2026 The New York Times'});
    expect(input.value).toBe('NY Times, Monday, December 28, 2026');
    expect(container.textContent).toContain('Please leave the title as it is');
  });

  it('warns when the uploader removes the prefix', () => {
    const input = open({title: 'Monday, December 28, 2026', copyright: '© 2026 The New York Times'});
    type(input, 'Monday, December 28, 2026');
    expect(container.querySelector('[role="alert"]').textContent).toContain('New York Times puzzle');
  });

  it('says nothing for other puzzles', () => {
    const input = open({title: 'Monday, December 28, 2026'});
    expect(input.value).toBe('Monday, December 28, 2026');
    expect(container.querySelector('.upload-modal--field-note')).toBeNull();
  });
});
