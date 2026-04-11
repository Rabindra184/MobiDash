import { expect } from 'chai';
import sinon from 'sinon';
import { InspectorService } from '../../src/inspector/InspectorService';

describe('InspectorService', () => {
  let service: InspectorService;
  let mockResolver: any;

  const ANDROID_PAGE_SOURCE = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy>
  <android.widget.FrameLayout bounds="[0,0][1080,1920]">
    <android.widget.TextView text="Hello" bounds="[10,20][200,50]" resource-id="com.example:id/title" />
    <android.widget.Button text="Submit" bounds="[300,400][500,450]" />
  </android.widget.FrameLayout>
</hierarchy>`;

  beforeEach(() => {
    mockResolver = {
      resolve: sinon.stub(),
    };
    service = new InspectorService(mockResolver);
  });

  it('should generate snapshot with hierarchy for android device', async () => {
    mockResolver.resolve.resolves({
      device: { udid: 'emulator-5554', platform: 'android' },
      manager: {
        getScreenshot: sinon.stub().resolves('base64screenshot'),
        getPageSource: sinon.stub().resolves(ANDROID_PAGE_SOURCE),
      },
    });

    const snapshot = await service.getSnapshot('emulator-5554');
    expect(snapshot.udid).to.equal('emulator-5554');
    expect(snapshot.platform).to.equal('android');
    expect(snapshot.screenshot).to.equal('base64screenshot');
    expect(snapshot.hierarchy).to.not.be.undefined;
    expect(snapshot.hierarchy.name).to.be.a('string');
  });

  it('should throw for unknown device', async () => {
    mockResolver.resolve.resolves(null);
    try {
      await service.getSnapshot('unknown');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('not found');
    }
  });

  it('should handle empty page source gracefully', async () => {
    mockResolver.resolve.resolves({
      device: { udid: 'emulator-5554', platform: 'android' },
      manager: {
        getScreenshot: sinon.stub().resolves('base64data'),
        getPageSource: sinon.stub().resolves(''),
      },
    });

    const snapshot = await service.getSnapshot('emulator-5554');
    expect(snapshot.hierarchy).to.not.be.undefined;
  });

  describe('XML parsing', () => {
    it('should parse Android bounds format [x1,y1][x2,y2]', () => {
      const rect = (service as any).parseAndroidBounds('[10,20][200,50]');
      expect(rect).to.deep.equal({ x: 10, y: 20, width: 190, height: 30 });
    });

    it('should return zero rect for invalid bounds', () => {
      const rect = (service as any).parseAndroidBounds('invalid');
      expect(rect).to.deep.equal({ x: 0, y: 0, width: 0, height: 0 });
    });
  });
});
