import { expect } from 'chai';
import {
  TapRequest,
  SwipeRequest,
  TextRequest,
  KeyEventRequest,
  ControlSuccessResponse,
  ControlErrorResponse,
} from '../../src/types/control';
import {
  StreamSession,
  StreamStatus,
  AndroidStreamSession,
  IOSStreamSession,
} from '../../src/types/stream';
import { CONTROL_ENDPOINTS } from '../../src/constants/control-endpoints';

describe('Control Types', () => {
  it('should define TapRequest with x and y', () => {
    const req: TapRequest = { x: 100, y: 200 };
    expect(req.x).to.equal(100);
    expect(req.y).to.equal(200);
  });

  it('should define SwipeRequest with start/end coordinates and duration', () => {
    const req: SwipeRequest = { x: 10, y: 20, endX: 300, endY: 400, duration: 500 };
    expect(req.endX).to.equal(300);
    expect(req.duration).to.equal(500);
  });

  it('should define TextRequest with text string', () => {
    const req: TextRequest = { text: 'hello' };
    expect(req.text).to.equal('hello');
  });

  it('should define KeyEventRequest with keyCode', () => {
    const req: KeyEventRequest = { keyCode: 'enter' };
    expect(req.keyCode).to.equal('enter');
  });

  it('should define ControlSuccessResponse', () => {
    const res: ControlSuccessResponse = { success: true };
    expect(res.success).to.be.true;
  });

  it('should define ControlErrorResponse', () => {
    const res: ControlErrorResponse = { error: 'something broke' };
    expect(res.error).to.equal('something broke');
  });

  it('should export CONTROL_ENDPOINTS with all paths', () => {
    expect(CONTROL_ENDPOINTS.TAP).to.equal('/:udid/tap');
    expect(CONTROL_ENDPOINTS.SWIPE).to.equal('/:udid/swipe');
    expect(CONTROL_ENDPOINTS.TEXT).to.equal('/:udid/text');
    expect(CONTROL_ENDPOINTS.KEYEVENT).to.equal('/:udid/keyevent');
    expect(CONTROL_ENDPOINTS.SCREENSHOT).to.equal('/:udid/screenshot');
    expect(CONTROL_ENDPOINTS.CLIPBOARD_GET).to.equal('/:udid/clipboard');
    expect(CONTROL_ENDPOINTS.CLIPBOARD_SET).to.equal('/:udid/clipboard');
    expect(CONTROL_ENDPOINTS.LOCK).to.equal('/:udid/lock');
    expect(CONTROL_ENDPOINTS.UNLOCK).to.equal('/:udid/unlock');
    expect(CONTROL_ENDPOINTS.INSTALL).to.equal('/:udid/install');
    expect(CONTROL_ENDPOINTS.UNINSTALL).to.equal('/:udid/uninstall');
    expect(CONTROL_ENDPOINTS.LIST_APPS).to.equal('/:udid/apps');
    expect(CONTROL_ENDPOINTS.SHELL).to.equal('/:udid/shell');
    expect(CONTROL_ENDPOINTS.LOGS).to.equal('/:udid/logs');
    expect(CONTROL_ENDPOINTS.STREAM_START).to.equal('/:udid/stream/start');
    expect(CONTROL_ENDPOINTS.STREAM_STOP).to.equal('/:udid/stream/stop');
    expect(CONTROL_ENDPOINTS.STREAM_STATUS).to.equal('/:udid/stream/status');
    expect(CONTROL_ENDPOINTS.STREAM_PROXY).to.equal('/:udid/stream');
  });

  it('should define StreamSession type', () => {
    const session: StreamSession = {
      udid: 'abc123',
      mjpegPort: 9100,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 1,
    };
    expect(session.status).to.equal('running');
  });
});
