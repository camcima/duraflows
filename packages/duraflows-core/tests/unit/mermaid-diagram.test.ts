import { describe, it, expect } from 'vitest';
import { toMermaidDiagram } from '../../src/diagram/mermaid-diagram.js';
import type { WorkflowDefinition } from '../../src/types/definition.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const minimalWorkflow: WorkflowDefinition = {
  name: 'minimal',
  initialState: 'only',
  states: {
    only: {},
  },
};

const twoStateWorkflow: WorkflowDefinition = {
  name: 'two-state',
  initialState: 'open',
  states: {
    open: {
      events: {
        Close: { targetState: 'closed' },
      },
    },
    closed: {},
  },
};

const orderWorkflow: WorkflowDefinition = {
  name: 'order',
  initialState: 'new',
  states: {
    new: {
      context: { paymentStatus: 'pending', isActive: true },
      events: {
        PaymentReceived: { targetState: 'exportable' },
        Cancel: { targetState: 'cancelled' },
      },
    },
    exportable: {
      context: { paymentStatus: 'paid' },
      events: {
        Export: {
          targetState: 'exported',
          errorState: 'export_failed',
          commands: [{ name: 'sendOrderToWarehouse' }, { name: 'notifyCustomer' }],
        },
      },
    },
    exported: {
      context: { shipmentStatus: 'shipped' },
      events: {
        Deliver: { targetState: 'delivered' },
      },
    },
    delivered: {
      context: { shipmentStatus: 'delivered', isActive: false },
      events: {
        TimeOut: { targetState: 'closed', timeout: { afterDays: 14 } },
      },
    },
    closed: {},
    cancelled: { context: { isActive: false } },
    export_failed: {
      events: {
        RetryExport: { targetState: 'exportable' },
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('toMermaidDiagram', () => {
  it('renders a minimal single-state workflow', () => {
    const result = toMermaidDiagram(minimalWorkflow);
    expect(result).toContain('flowchart TB');
    expect(result).toContain('_start@{ shape: sm-circ }');
    expect(result).toContain('only["<b>only</b>"]:::stateNode');
    expect(result).toContain('_start --> only');
    expect(result).toContain('only --> _end');
    expect(result).toContain('_end@{ shape: framed-circle }');
  });

  it('renders a simple two-state workflow with event nodes', () => {
    const result = toMermaidDiagram(twoStateWorkflow);
    expect(result).toContain('open["<b>open</b>"]:::stateNode');
    expect(result).toContain('closed["<b>closed</b>"]:::stateNode');
    expect(result).toContain('open__Close(["Close"])');
    expect(result).toContain('open --> open__Close');
    expect(result).toContain('open__Close --> closed');
    expect(result).toContain('closed --> _end');
  });

  it('renders the full order workflow (golden-file test)', () => {
    const result = toMermaidDiagram(orderWorkflow);
    expect(result).toBe(
      [
        'flowchart TB',
        '',
        '    classDef stateNode fill:#f1f5f9,stroke:#64748b,stroke-width:2px,color:#1e293b,font-size:20px',
        '',
        '    _start@{ shape: sm-circ }',
        '    new["<b>new</b>"]:::stateNode',
        '    exportable["<b>exportable</b>"]:::stateNode',
        '    exported["<b>exported</b>"]:::stateNode',
        '    delivered["<b>delivered</b>"]:::stateNode',
        '    closed["<b>closed</b>"]:::stateNode',
        '    cancelled["<b>cancelled</b>"]:::stateNode',
        '    export_failed["<b>export_failed</b>"]:::stateNode',
        '    _end@{ shape: framed-circle }',
        '',
        '    _start --> new',
        '',
        '    new__PaymentReceived(["PaymentReceived"])',
        '    new --> new__PaymentReceived',
        '    new__PaymentReceived --> exportable',
        '    new__Cancel(["Cancel"])',
        '    new --> new__Cancel',
        '    new__Cancel --> cancelled',
        '',
        '    exportable__Export(["Export"])',
        '    exportable --> exportable__Export',
        '    exportable__Export --> exported',
        '    exportable__Export --> export_failed',
        '',
        '    exported__Deliver(["Deliver"])',
        '    exported --> exported__Deliver',
        '    exported__Deliver --> delivered',
        '',
        '    delivered__TimeOut(["TimeOut ⧖14d"])',
        '    delivered --> delivered__TimeOut',
        '    delivered__TimeOut --> closed',
        '',
        '    export_failed__RetryExport(["RetryExport"])',
        '    export_failed --> export_failed__RetryExport',
        '    export_failed__RetryExport --> exportable',
        '',
        '    closed --> _end',
        '    cancelled --> _end',
        '',
        '    linkStyle 0,1,3,5,8,10,12,14,15 stroke-width:3px',
        '    linkStyle 2,4,6,9,11,13 stroke:#22c55e,stroke-width:3px',
        '    linkStyle 7 stroke:#dc3545,stroke-width:3px,stroke-dasharray:5',
        '',
      ].join('\n'),
    );
  });

  it('uses separate arrows for success and error paths', () => {
    const def: WorkflowDefinition = {
      name: 'error-test',
      initialState: 'a',
      states: {
        a: {
          events: {
            Go: { targetState: 'b', errorState: 'c' },
          },
        },
        b: {},
        c: {},
      },
    };
    const result = toMermaidDiagram(def);
    expect(result).toContain('a__Go(["Go"])');
    expect(result).toContain('a --> a__Go');
    expect(result).toContain('a__Go --> b');
    expect(result).toContain('a__Go --> c');
    expect(result).toContain('stroke:#22c55e');
    expect(result).toContain('stroke:#dc3545');
  });

  it('renders event with only errorState (no targetState)', () => {
    const def: WorkflowDefinition = {
      name: 'error-only',
      initialState: 'a',
      states: {
        a: {
          events: {
            Fail: { errorState: 'err' },
          },
        },
        err: {},
      },
    };
    const result = toMermaidDiagram(def);
    expect(result).toContain('a__Fail --> err');
    expect(result).toContain('stroke:#dc3545');
    expect(result).not.toContain('stroke:#22c55e');
  });
});

describe('edge coloring', () => {
  it('applies green linkStyle to success edges and red to error edges', () => {
    const def: WorkflowDefinition = {
      name: 'multi-error',
      initialState: 'a',
      states: {
        a: {
          events: {
            Go: { targetState: 'b', errorState: 'c' },
            Try: { targetState: 'd', errorState: 'e' },
          },
        },
        b: {},
        c: {},
        d: {},
        e: {},
      },
    };
    const result = toMermaidDiagram(def);
    // Edge 0: _start --> a (plain)
    // Edge 1: a --> a__Go (plain)
    // Edge 2: a__Go --> b (green)
    // Edge 3: a__Go --> c (red)
    // Edge 4: a --> a__Try (plain)
    // Edge 5: a__Try --> d (green)
    // Edge 6: a__Try --> e (red)
    // Edge 7: b --> _end (plain)
    // Edge 8: c --> _end (plain)
    // Edge 9: d --> _end (plain)
    // Edge 10: e --> _end (plain)
    expect(result).toContain('linkStyle 0,1,4,7,8,9,10 stroke-width:3px');
    expect(result).toContain('linkStyle 2,5 stroke:#22c55e,stroke-width:3px');
    expect(result).toContain('linkStyle 3,6 stroke:#dc3545,stroke-width:3px,stroke-dasharray:5');
  });

  it('omits colored linkStyle when there are no events with targets', () => {
    const result = toMermaidDiagram(minimalWorkflow);
    expect(result).not.toContain('stroke:#22c55e');
    expect(result).not.toContain('stroke:#dc3545');
    // But still has plain linkStyle
    expect(result).toContain('linkStyle');
  });
});

describe('timeout formatting', () => {
  it('formats days with hourglass emoji', () => {
    const def: WorkflowDefinition = {
      name: 't',
      initialState: 'a',
      states: {
        a: {
          events: {
            Expire: { targetState: 'b', timeout: { afterDays: 14 } },
          },
        },
        b: {},
      },
    };
    expect(toMermaidDiagram(def)).toContain('Expire ⧖14d');
  });

  it('formats hours and minutes', () => {
    const def: WorkflowDefinition = {
      name: 't',
      initialState: 'a',
      states: {
        a: {
          events: {
            Expire: {
              targetState: 'b',
              timeout: { afterHours: 2, afterMinutes: 30 },
            },
          },
        },
        b: {},
      },
    };
    expect(toMermaidDiagram(def)).toContain('Expire ⧖2h 30m');
  });

  it('formats days and hours', () => {
    const def: WorkflowDefinition = {
      name: 't',
      initialState: 'a',
      states: {
        a: {
          events: {
            Expire: {
              targetState: 'b',
              timeout: { afterDays: 1, afterHours: 12 },
            },
          },
        },
        b: {},
      },
    };
    expect(toMermaidDiagram(def)).toContain('Expire ⧖1d 12h');
  });
});

describe('showCommands option', () => {
  const def: WorkflowDefinition = {
    name: 'cmd-test',
    initialState: 'a',
    states: {
      a: {
        events: {
          Go: {
            targetState: 'b',
            commands: [{ name: 'doX' }, { name: 'doY' }],
          },
        },
      },
      b: {},
    },
  };

  it('hides commands by default', () => {
    const result = toMermaidDiagram(def);
    expect(result).toContain('(["Go"])');
    expect(result).not.toContain('doX');
  });

  it('shows commands on separate lines in small italic when enabled', () => {
    const result = toMermaidDiagram(def, { showCommands: true });
    expect(result).toContain('Go<br/><small><i>doX<br/>doY</i></small>');
  });
});

describe('onEnter transitions', () => {
  it('renders onEnter as 🗲 event node', () => {
    const def: WorkflowDefinition = {
      name: 'on-enter',
      initialState: 'a',
      states: {
        a: {
          events: { Go: { targetState: 'b' } },
        },
        b: {
          onEnter: { targetState: 'c' },
        },
        c: {},
      },
    };
    const result = toMermaidDiagram(def);
    expect(result).toContain('b__onEnter(["🗲"])');
    expect(result).toContain('b --> b__onEnter');
    expect(result).toContain('b__onEnter --> c');
  });

  it('renders onEnter error as red arrow from event node', () => {
    const def: WorkflowDefinition = {
      name: 'on-enter-err',
      initialState: 'a',
      states: {
        a: {
          events: { Go: { targetState: 'b' } },
        },
        b: {
          onEnter: {
            targetState: 'c',
            errorState: 'd',
            commands: [{ name: 'validate' }],
          },
        },
        c: {},
        d: {},
      },
    };
    const result = toMermaidDiagram(def);
    expect(result).toContain('b__onEnter --> c');
    expect(result).toContain('b__onEnter --> d');
    expect(result).toContain('stroke:#22c55e');
    expect(result).toContain('stroke:#dc3545');
  });

  it('shows commands on separate lines in small italic on onEnter when showCommands is true', () => {
    const def: WorkflowDefinition = {
      name: 'on-enter-cmds',
      initialState: 'a',
      states: {
        a: {
          onEnter: {
            targetState: 'b',
            commands: [{ name: 'init' }, { name: 'setup' }],
          },
        },
        b: {},
      },
    };
    const result = toMermaidDiagram(def, { showCommands: true });
    expect(result).toContain('🗲<br/><small><i>init<br/>setup</i></small>');
  });
});

describe('terminal state detection', () => {
  it('marks states with no events and no onEnter targetState as terminal', () => {
    const result = toMermaidDiagram(twoStateWorkflow);
    expect(result).toContain('closed --> _end');
  });

  it('does not mark states with events as terminal', () => {
    const result = toMermaidDiagram(twoStateWorkflow);
    expect(result).not.toContain('open --> _end');
  });

  it('does not mark states with onEnter targetState as terminal', () => {
    const def: WorkflowDefinition = {
      name: 'pass-through',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'b' },
        },
        b: {},
      },
    };
    const result = toMermaidDiagram(def);
    expect(result).not.toContain('a --> _end');
    expect(result).toContain('b --> _end');
  });
});

describe('direction option', () => {
  it('uses TB by default', () => {
    const result = toMermaidDiagram(minimalWorkflow);
    expect(result).toContain('flowchart TB');
  });

  it('uses LR when specified', () => {
    const result = toMermaidDiagram(minimalWorkflow, { direction: 'LR' });
    expect(result).toContain('flowchart LR');
  });
});

describe('node shapes', () => {
  it('uses styled rectangles with bold text for states', () => {
    const result = toMermaidDiagram(twoStateWorkflow);
    expect(result).toContain('open["<b>open</b>"]:::stateNode');
    expect(result).toContain('closed["<b>closed</b>"]:::stateNode');
    expect(result).toContain(
      'classDef stateNode fill:#f1f5f9,stroke:#64748b,stroke-width:2px,color:#1e293b,font-size:20px',
    );
  });

  it('uses stadium (rounded) shape for event nodes', () => {
    const result = toMermaidDiagram(twoStateWorkflow);
    expect(result).toContain('open__Close(["Close"])');
  });

  it('uses sm-circ for start and framed-circle for end', () => {
    const result = toMermaidDiagram(minimalWorkflow);
    expect(result).toContain('_start@{ shape: sm-circ }');
    expect(result).toContain('_end@{ shape: framed-circle }');
  });
});

describe('special characters in names', () => {
  it('sanitizes node ids and escapes labels', () => {
    const diagram = toMermaidDiagram({
      name: 'wf',
      initialState: 'draft <v1>',
      states: {
        'draft <v1>': { events: { 'approve "fast"': { targetState: 'done' } } },
        done: {},
      },
    });
    // Labels must be HTML-escaped
    expect(diagram).toContain('draft &lt;v1&gt;');
    expect(diagram).toContain('approve &quot;fast&quot;');
    // Raw unescaped forms must NOT appear in label text
    expect(diagram).not.toContain('<b>draft <v1></b>');
    // Node ids must be sanitized to [A-Za-z0-9_] — the raw state name with
    // spaces/angle brackets must never appear as a bare node id token.
    expect(diagram).not.toMatch(/(^|\s)draft <v1>(\[|__| -->)/);
  });

  it('escapes command names containing special characters when showCommands is enabled', () => {
    const diagram = toMermaidDiagram(
      {
        name: 'wf',
        initialState: 'a',
        states: {
          a: {
            events: {
              Go: {
                targetState: 'b',
                commands: [{ name: 'send<email>"now"' }],
              },
            },
          },
          b: {},
        },
      },
      { showCommands: true },
    );
    expect(diagram).toContain('send&lt;email&gt;&quot;now&quot;');
    expect(diagram).not.toContain('send<email>"now"');
  });
});

describe('state with both events and onEnter', () => {
  it('emits onEnter node before event nodes', () => {
    const def: WorkflowDefinition = {
      name: 'mixed',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'b' },
          events: {
            Skip: { targetState: 'c' },
          },
        },
        b: {},
        c: {},
      },
    };
    const result = toMermaidDiagram(def);
    const autoIdx = result.indexOf('a__onEnter');
    const skipIdx = result.indexOf('a__Skip');
    expect(autoIdx).toBeLessThan(skipIdx);
  });
});

describe('fallback and edge cases', () => {
  it('uses the _node fallback id for a state name that sanitizes to empty', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: '',
      states: {
        '': {},
      },
    };
    const diagram = toMermaidDiagram(def);
    // The empty state name sanitizes to "" — the allocator falls back to "_node".
    expect(diagram).toContain('_node["<b></b>"]:::stateNode');
    expect(diagram).toContain('_start --> _node');
  });

  it('emits no _end node when the workflow has no terminal states', () => {
    const def: WorkflowDefinition = {
      name: 'ping-pong',
      initialState: 'a',
      states: {
        a: { events: { go: { targetState: 'b' } } },
        b: { events: { back: { targetState: 'a' } } },
      },
    };
    const diagram = toMermaidDiagram(def);
    expect(diagram).not.toContain('_end@');
    expect(diagram).not.toContain('--> _end');
  });

  it('renders onEnter with only errorState — error edge but no success edge', () => {
    const def: WorkflowDefinition = {
      name: 'on-enter-error-only',
      initialState: 'a',
      states: {
        a: {
          onEnter: {
            errorState: 'err',
            commands: [{ name: 'mayFail' }],
          },
        },
        err: {},
      },
    };
    const diagram = toMermaidDiagram(def);
    expect(diagram).toContain('a__onEnter(["🗲"])');
    expect(diagram).toContain('a --> a__onEnter');
    expect(diagram).toContain('a__onEnter --> err');
    // The only colored edge is the error edge — no success edge exists.
    expect(diagram).toContain('stroke:#dc3545');
    expect(diagram).not.toContain('stroke:#22c55e');
  });
});

describe('node id collisions', () => {
  it('keeps distinct ids for names that sanitize identically', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a b',
      states: {
        'a b': { events: { go: { targetState: 'a_b' } } },
        a_b: {},
      },
    };
    const diagram = toMermaidDiagram(def);
    // Both states get their own node definitions with distinct ids.
    expect(diagram).toContain('a_b["<b>a b</b>"]');
    expect(diagram).toContain('a_b_2["<b>a_b</b>"]');
    // The transition must point at the second state's id, not the first's.
    expect(diagram).toContain('a_b__go --> a_b_2');
  });

  it('does not collide with the synthetic _start and _end nodes', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: '*start',
      states: {
        '*start': { events: { finish: { targetState: '-end' } } },
        '-end': {},
      },
    };
    const diagram = toMermaidDiagram(def);
    // "*start" sanitizes to "_start" (reserved) and "-end" to "_end" (reserved),
    // so both must receive suffixed ids.
    expect(diagram).toContain('_start_2["<b>*start</b>"]');
    expect(diagram).toContain('_end_2["<b>-end</b>"]');
    expect(diagram).toContain('_start --> _start_2');
    expect(diagram).toContain('_end_2 --> _end');
  });

  it('disambiguates event nodes whose joined ids would collide', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: { events: { b__c: { targetState: 'done' } } },
        a__b: { events: { c: { targetState: 'done' } } },
        done: {},
      },
    };
    const diagram = toMermaidDiagram(def);
    // state "a" + event "b__c" and state "a__b" + event "c" both join to
    // "a__b__c" — the allocator must keep them distinct.
    expect(diagram).toContain('a --> a__b__c');
    expect(diagram).toContain('a__b --> a__b__c_2');
  });
});

describe('Mermaid keyword state names', () => {
  // Bare flowchart keywords used as node ids make mermaid.parse fail with
  // "Parse error" (verified against mermaid@11.4.1). Matching is
  // case-sensitive: "End" or "Class" parse fine and keep their ids.
  const keywords = [
    'end',
    'class',
    'classDef',
    'style',
    'click',
    'graph',
    'subgraph',
    'flowchart',
    'linkStyle',
    'interpolate',
    'call',
    'href',
    '_self',
    '_blank',
    '_parent',
    '_top',
  ];

  it.each(keywords)(
    'maps the keyword state %s to a non-keyword id and keeps its label',
    (keyword) => {
      const def: WorkflowDefinition = {
        name: 'wf',
        initialState: 'start',
        states: {
          start: { events: { go: { targetState: keyword } } },
          [keyword]: { events: { again: { targetState: 'done' } } },
          done: {},
        },
      };
      const diagram = toMermaidDiagram(def);
      const id = `${keyword}_2`;
      expect(diagram).toContain(`    ${id}["<b>${keyword}</b>"]:::stateNode`);
      expect(diagram).toContain(`start__go --> ${id}`);
      expect(diagram).toContain(`    ${id} --> ${id}__again`);
      // The keyword must never appear as a bare node id (definition, edge
      // source, or edge target).
      expect(diagram).not.toMatch(new RegExp(`^\\s+${keyword}(\\[| -->)|--> ${keyword}$`, 'm'));
    },
  );

  it('maps a keyword initial state and terminal state consistently', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'graph',
      states: {
        graph: { events: { finish: { targetState: 'end' } } },
        end: {},
      },
    };
    const diagram = toMermaidDiagram(def);
    expect(diagram).toContain('_start --> graph_2');
    expect(diagram).toContain('graph_2__finish --> end_2');
    expect(diagram).toContain('end_2 --> _end');
  });

  it('leaves case variants and non-breaking words unchanged', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'End',
      states: {
        End: { events: { go: { targetState: 'default' } } },
        default: { events: { go: { targetState: 'direction' } } },
        direction: { events: { go: { targetState: 'endpoint' } } },
        endpoint: {},
      },
    };
    const diagram = toMermaidDiagram(def);
    expect(diagram).toContain('    End["<b>End</b>"]:::stateNode');
    expect(diagram).toContain('    default["<b>default</b>"]:::stateNode');
    expect(diagram).toContain('    direction["<b>direction</b>"]:::stateNode');
    expect(diagram).toContain('    endpoint["<b>endpoint</b>"]:::stateNode');
  });

  it('does not collide with a real state that already uses the mapped id', () => {
    // "end_2" is declared first and owns that id, so "end" must move on.
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'end_2',
      states: {
        end_2: { events: { go: { targetState: 'end' } } },
        end: {},
      },
    };
    const diagram = toMermaidDiagram(def);
    expect(diagram).toContain('    end_2["<b>end_2</b>"]:::stateNode');
    expect(diagram).toContain('    end_3["<b>end</b>"]:::stateNode');
    expect(diagram).toContain('end_2__go --> end_3');
    expect(diagram).toContain('end_3 --> _end');
  });

  it('gives a real state declared after the keyword state its own id', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'end',
      states: {
        end: { events: { go: { targetState: 'end_2' } } },
        end_2: {},
      },
    };
    const diagram = toMermaidDiagram(def);
    expect(diagram).toContain('    end_2["<b>end</b>"]:::stateNode');
    expect(diagram).toContain('    end_2_2["<b>end_2</b>"]:::stateNode');
    expect(diagram).toContain('end_2__go --> end_2_2');
  });

  it('maps a name that only sanitizes to a keyword', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: '_top',
      states: {
        '-top': {},
        _top: { events: { go: { targetState: '-top' } } },
      },
    };
    const diagram = toMermaidDiagram(def);
    expect(diagram).toContain('    _top_2["<b>-top</b>"]:::stateNode');
    expect(diagram).toContain('    _top_3["<b>_top</b>"]:::stateNode');
  });
});
