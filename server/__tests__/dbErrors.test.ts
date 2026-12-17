import {groupDbUnavailable, isDbUnavailable} from '../dbErrors';

const withCode = (code: string, message = 'x') => Object.assign(new Error(message), {code});

describe('isDbUnavailable', () => {
  it.each([
    ['admin shutdown', withCode('57P01')],
    ['crash shutdown', withCode('57P02')],
    ['cannot connect now (starting up)', withCode('57P03')],
    ['connection failure', withCode('08006')],
    ['unable to establish a connection', withCode('08001')],
    ['a refused connection', withCode('ECONNREFUSED')],
    ['a reset connection', withCode('ECONNRESET')],
    ['a terminated connection', new Error('Connection terminated unexpectedly')],
    ['a connection timeout', new Error('Connection terminated due to connection timeout')],
    ['a pool checkout timeout', new Error('timeout exceeded when trying to connect')],
    ['a shutting-down message without a code', new Error('the database system is shutting down')],
    [
      'an AggregateError of refused connections',
      new AggregateError([withCode('ECONNREFUSED'), withCode('ECONNREFUSED')], ''),
    ],
  ])('recognizes %s', (_label, err) => {
    expect(isDbUnavailable(err)).toBe(true);
  });

  it.each([
    ['a unique violation', withCode('23505', 'duplicate key value')],
    ['a statement timeout', withCode('57014', 'canceling statement due to statement timeout')],
    ['a syntax error', withCode('42601')],
    ['a plain bug', new TypeError('cannot read properties of undefined')],
    [
      'an AggregateError with an unrelated cause',
      new AggregateError([withCode('ECONNREFUSED'), new Error('x')]),
    ],
    ['an empty AggregateError', new AggregateError([])],
    ['null', null],
    ['a string', 'ECONNREFUSED'],
    ['a non-string code', {code: 57}],
  ])('does not treat %s as an outage', (_label, err) => {
    expect(isDbUnavailable(err)).toBe(false);
  });
});

describe('groupDbUnavailable', () => {
  it('folds outage errors into one warning-level issue', () => {
    const event = groupDbUnavailable({level: 'error'}, {originalException: withCode('57P01')});
    expect(event).toEqual({level: 'warning', fingerprint: ['db-unavailable']});
  });

  it('leaves other errors alone', () => {
    const event = groupDbUnavailable({level: 'error'}, {originalException: new Error('bug')});
    expect(event).toEqual({level: 'error'});
  });

  it('copes with a missing hint', () => {
    expect(groupDbUnavailable({level: 'error'}, undefined)).toEqual({level: 'error'});
  });
});
