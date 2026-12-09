/**
 * The address the real-database suites connect to. macOS can take about 5 s to look up
 * `localhost`, which is Prisma's whole connect timeout, so a suite never uses the name.
 */
import { expect } from 'chai';
import { TEST_DATABASE_URL, loopbackByAddress } from './support/testDb';

describe('the test database address', () => {
  it('names localhost by its address, keeping the rest of the URL', () => {
    expect(
      loopbackByAddress('postgresql://xenon:p%40ss@localhost:5432/xenon_test?schema=a'),
    ).to.equal('postgresql://xenon:p%40ss@127.0.0.1:5432/xenon_test?schema=a');
    expect(loopbackByAddress('postgresql://postgres:test@LocalHost/postgres')).to.equal(
      'postgresql://postgres:test@127.0.0.1/postgres',
    );
  });

  it('leaves any other URL as it was written', () => {
    for (const url of [
      'postgresql://postgres:test@127.0.0.1:54329/postgres',
      'postgresql://postgres:test@[::1]:5432/postgres',
      'postgresql://postgres:test@localhost.example.com:5432/postgres',
      'postgresql://localhost:test@db:5432/localhost',
      'not a url',
    ]) {
      expect(loopbackByAddress(url)).to.equal(url);
    }
  });

  it('is what the database suites connect with', () => {
    expect(TEST_DATABASE_URL).to.equal(loopbackByAddress(process.env.XENON_TEST_DATABASE_URL));
  });

  it('stays unset when no database is configured', () => {
    expect(loopbackByAddress(undefined)).to.equal(undefined);
  });
});
