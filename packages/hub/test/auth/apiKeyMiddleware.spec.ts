import { expect }            from 'chai';
import * as sinon            from 'sinon';
import { makeApiKeyMiddleware } from '../../src/auth/apiKeyMiddleware';
import type { Request, Response, NextFunction } from 'express';

function makeReq(headers: Record<string, string> = {}): Request {
  return { headers } as unknown as Request;
}

function makeRes(): { status: sinon.SinonStub; json: sinon.SinonStub } {
  const res: any = {};
  res.status = sinon.stub().returns(res);
  res.json   = sinon.stub().returns(res);
  return res;
}

describe('apiKeyMiddleware', () => {
  it('should call next() when no API key is required (single-machine mode)', () => {
    const middleware = makeApiKeyMiddleware(null);
    const next       = sinon.stub();
    middleware(makeReq() as any, makeRes() as any, next);
    expect(next.calledOnce).to.be.true;
  });

  it('should call next() when the correct API key is provided', () => {
    const middleware = makeApiKeyMiddleware('my-key');
    const next       = sinon.stub();
    middleware(makeReq({ 'x-xenon-api-key': 'my-key' }) as any, makeRes() as any, next);
    expect(next.calledOnce).to.be.true;
  });

  it('should return 401 when API key is missing', () => {
    const middleware = makeApiKeyMiddleware('my-key');
    const next       = sinon.stub();
    const res        = makeRes();
    middleware(makeReq() as any, res as any, next);
    expect(res.status.calledWith(401)).to.be.true;
    expect(next.called).to.be.false;
  });

  it('should return 401 when API key is wrong', () => {
    const middleware = makeApiKeyMiddleware('my-key');
    const next       = sinon.stub();
    const res        = makeRes();
    middleware(makeReq({ 'x-xenon-api-key': 'wrong-key' }) as any, res as any, next);
    expect(res.status.calledWith(401)).to.be.true;
    expect(next.called).to.be.false;
  });

  it('should call next() when apiKey query param matches (fallback for <img>)', () => {
    const middleware = makeApiKeyMiddleware('my-key');
    const next       = sinon.stub();
    const req        = { headers: {}, query: { apiKey: 'my-key' } } as unknown;
    middleware(req as any, makeRes() as any, next);
    expect(next.calledOnce).to.be.true;
  });

  it('should return 401 when apiKey query param is wrong', () => {
    const middleware = makeApiKeyMiddleware('my-key');
    const next       = sinon.stub();
    const res        = makeRes();
    const req        = { headers: {}, query: { apiKey: 'wrong' } } as unknown;
    middleware(req as any, res as any, next);
    expect(res.status.calledWith(401)).to.be.true;
    expect(next.called).to.be.false;
  });
});
