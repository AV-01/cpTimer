cmake_minimum_required(VERSION 3.16)
project(cptimer_cloud LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(CORE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../native/ios/Core")
set(CFOP_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../packages/cfop")

add_library(cptimer_cfop STATIC
  "${CFOP_DIR}/src/Analysis.cpp"
  "${CORE_DIR}/CubeEngine.cpp"
)
target_include_directories(cptimer_cfop PUBLIC "${CFOP_DIR}/src" "${CORE_DIR}")

add_executable(cptimer_cloud
  cloud_cli.cpp
  "${CORE_DIR}/CubeVisionFit.cpp"
  "${CORE_DIR}/CubeDecoder.cpp"
  "${CORE_DIR}/CubeCoach.cpp"
)
target_include_directories(cptimer_cloud PRIVATE "${CORE_DIR}")
target_link_libraries(cptimer_cloud PRIVATE cptimer_cfop)

add_executable(cfop "${CFOP_DIR}/src/main.cpp")
target_link_libraries(cfop PRIVATE cptimer_cfop)
