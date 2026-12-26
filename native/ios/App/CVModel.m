#import "CVModel.h"
#import <CoreML/CoreML.h>
#import <TargetConditionals.h>

static void ModelError(NSError **error, NSString *message) {
    if (error) *error = [NSError errorWithDomain:@"CubeVision.Inference" code:1
                                       userInfo:@{NSLocalizedDescriptionKey: message}];
}

@implementation CVCubeTensor {
    MLMultiArray *_owner;
}

- (instancetype)initWithArray:(MLMultiArray *)array error:(NSError **)error {
    self = [super init];
    if (!self) return nil;
    if (array.dataType != MLMultiArrayDataTypeFloat32) {
        ModelError(error, @"The compiled cube model must return float32 output.");
        return nil;
    }
    _dims = array.shape;
    NSInteger stride = 1;
    BOOL contiguous = YES;
    for (NSInteger i = array.shape.count - 1; i >= 0; --i) {
        if (array.shape[i].integerValue > 1 && array.strides[i].integerValue != stride) contiguous = NO;
        stride *= array.shape[i].integerValue;
    }
    _owner = array;
    if (contiguous) {
        _data = [NSData dataWithBytesNoCopy:array.dataPointer length:array.count * sizeof(float) freeWhenDone:NO];
    } else {
        // Core ML may use padded storage even for a contiguous logical tensor.
        NSMutableData *packed = [NSMutableData dataWithLength:array.count * sizeof(float)];
        float *dest = packed.mutableBytes;
        for (NSInteger i = 0; i < array.count; ++i) dest[i] = array[i].floatValue;
        _data = packed;
    }
    return self;
}

- (const float *)floatBytes {
    return (const float *)_data.bytes;
}

- (NSInteger)floatCount {
    return (NSInteger)(_data.length / sizeof(float));
}
@end

@implementation CVCubeModel {
    MLModel *_model;
    MLMultiArray *_input;
    MLDictionaryFeatureProvider *_features;
    MLPredictionOptions *_predictionOptions;
    NSString *_backendDescription;
    NSString *_diagnostics;
    NSUInteger _byteCount;
}

- (instancetype)initWithModelPath:(NSString *)path edge:(NSInteger)edge error:(NSError **)error {
    self = [super init];
    if (!self) return nil;
    _byteCount = 3 * edge * edge * sizeof(float);
    _input = [[MLMultiArray alloc] initWithShape:@[@1, @3, @(edge), @(edge)]
                                      dataType:MLMultiArrayDataTypeFloat32 error:error];
    if (!_input) return nil;
    memset(_input.dataPointer, 0, _byteCount);
    _features = [[MLDictionaryFeatureProvider alloc] initWithDictionary:@{@"images": _input} error:error];
    if (!_features) return nil;
    _predictionOptions = [MLPredictionOptions new];
    NSMutableArray<NSString *> *attempts = [NSMutableArray new];
    NSArray<NSNumber *> *policies;
#if TARGET_OS_SIMULATOR
    // CPU testing here is explicit. A simulator cannot verify phone placement.
    policies = @[@(MLComputeUnitsCPUOnly)];
#else
    // Mixed fp16/fp32 ML Program: backbone/neck convolutions target the ANE via All,
    // falling back to CPUAndGPU if needed.
    policies = @[@(MLComputeUnitsAll), @(MLComputeUnitsCPUAndGPU)];
#endif
    NSURL *url = [NSURL fileURLWithPath:path isDirectory:YES];
    for (NSNumber *policy in policies) {
        MLModelConfiguration *configuration = [MLModelConfiguration new];
        configuration.computeUnits = policy.integerValue;
        NSError *failure = nil;
        CFAbsoluteTime start = CFAbsoluteTimeGetCurrent();
        _model = [MLModel modelWithContentsOfURL:url configuration:configuration error:&failure];
        if (_model) {
            MLFeatureDescription *input = _model.modelDescription.inputDescriptionsByName[@"images"];
            MLFeatureDescription *output = _model.modelDescription.outputDescriptionsByName[@"output0"];
            if (![input.multiArrayConstraint.shape isEqual:_input.shape] || !output ||
                output.multiArrayConstraint.dataType != MLMultiArrayDataTypeFloat32) {
                ModelError(&failure, @"The compiled cube model does not match the versioned tensor interface.");
            } else if ([self predictWithCurrentInput:&failure]) {
                double warmupMs = (CFAbsoluteTimeGetCurrent() - start) * 1000;
#if TARGET_OS_SIMULATOR
                _backendDescription = @"Apple Core ML (simulator CPU)";
#else
                _backendDescription = policy.integerValue == MLComputeUnitsAll
                    ? @"Apple Core ML (ANE/GPU allowed, mixed fp16)"
                    : @"Apple Core ML (GPU allowed, mixed fp16)";
#endif
                [attempts addObject:[NSString stringWithFormat:@"Loaded and predicted %@, computeUnits=%ld, warmup=%.1fms. Core ML selects per-op hardware; this label is a policy, not a measured ANE assignment.",
                    url.lastPathComponent, (long)configuration.computeUnits, warmupMs]];
                _diagnostics = [attempts componentsJoinedByString:@"\n"];
                return self;
            }
        }
        [attempts addObject:[NSString stringWithFormat:@"computeUnits=%ld: %@", (long)policy.integerValue,
            failure.description ?: @"Core ML did not return a model or an output."]];
        _model = nil;
    }
    ModelError(error, [NSString stringWithFormat:@"Could not initialize the compiled %@ cube model.\n%@",
        edge == 640 ? @"detector" : @"pose", [attempts componentsJoinedByString:@"\n"]]);
    return nil;
}

- (NSString *)backendDescription { return _backendDescription; }
- (NSString *)diagnostics { return _diagnostics; }
- (float *)inputFloatPointer { return (float *)_input.dataPointer; }
- (NSUInteger)inputByteCount { return _byteCount; }

- (CVCubeTensor *)predictWithCurrentInput:(NSError **)error {
    id<MLFeatureProvider> result = [_model predictionFromFeatures:_features options:_predictionOptions error:error];
    if (!result) return nil;
    MLMultiArray *array = [result featureValueForName:@"output0"].multiArrayValue;
    if (!array) {
        ModelError(error, @"The compiled cube model returned no output0 tensor.");
        return nil;
    }
    return [[CVCubeTensor alloc] initWithArray:array error:error];
}

- (CVCubeTensor *)runWithBytes:(const void *)bytes count:(NSUInteger)count error:(NSError **)error {
    if (count != _byteCount) {
        ModelError(error, @"Wrong cube model input tensor size.");
        return nil;
    }
    memcpy(_input.dataPointer, bytes, count);
    return [self predictWithCurrentInput:error];
}
@end
