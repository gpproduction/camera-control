// Finds people in JPEG frames with Apple's Vision framework (the same detection Churchfront's
// app used), for Mac Vision tracking (Dec 20). Compiled on the Mac by lib/vision.js the first
// time, like ndi-tally.c.
//
// Protocol, binary in / JSON out:
//   stdin:  4 bytes big-endian length, then that many bytes of JPEG, repeated.
//   stdout: "ready" once at start, then one line per frame:
//           {"boxes":[{"x":0.12,"y":0.2,"w":0.1,"h":0.5,"c":0.98}],"ms":12}
//           x,y are the box's top-left as fractions of the picture (Vision answers bottom-left;
//           flipped here), c is Vision's confidence. upperBodyOnly finds head-and-shoulders, so
//           someone standing behind a podium still counts.
//
// Build: cc -O2 -fobjc-arc -framework Foundation -framework Vision -o build/person-detect person-detect.m

#import <Foundation/Foundation.h>
#import <Vision/Vision.h>
#include <unistd.h>

static BOOL readAll(int fd, void *buf, size_t n) {
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, (char *)buf + got, n - got);
    if (r <= 0) return NO;
    got += (size_t)r;
  }
  return YES;
}

int main(void) {
  fprintf(stdout, "ready\n");
  fflush(stdout);
  while (1) {
    @autoreleasepool {
      uint8_t hdr[4];
      if (!readAll(0, hdr, 4)) break;
      uint32_t len = ((uint32_t)hdr[0] << 24) | ((uint32_t)hdr[1] << 16) | ((uint32_t)hdr[2] << 8) | hdr[3];
      if (len == 0 || len > 32u * 1024 * 1024) break;
      NSMutableData *jpeg = [NSMutableData dataWithLength:len];
      if (!readAll(0, jpeg.mutableBytes, len)) break;

      NSDate *t0 = [NSDate date];
      VNDetectHumanRectanglesRequest *req = [[VNDetectHumanRectanglesRequest alloc] init];
      if (@available(macOS 12.0, *)) req.upperBodyOnly = YES;
      VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithData:jpeg options:@{}];
      NSError *err = nil;
      [handler performRequests:@[ req ] error:&err];

      NSMutableArray *boxes = [NSMutableArray array];
      if (!err) {
        for (VNDetectedObjectObservation *o in req.results) {
          CGRect r = o.boundingBox; // normalized, origin bottom-left
          [boxes addObject:@{ @"x": @(r.origin.x), @"y": @(1.0 - r.origin.y - r.size.height),
                              @"w": @(r.size.width), @"h": @(r.size.height), @"c": @(o.confidence) }];
        }
      }
      NSDictionary *out = @{ @"boxes": boxes, @"ms": @((int)(-[t0 timeIntervalSinceNow] * 1000)),
                             @"error": err ? (err.localizedDescription ?: @"failed") : [NSNull null] };
      NSData *json = [NSJSONSerialization dataWithJSONObject:out options:0 error:nil];
      fwrite(json.bytes, 1, json.length, stdout);
      fputc('\n', stdout);
      fflush(stdout);
    }
  }
  return 0;
}
