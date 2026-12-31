// macOS: observe the server itself, including Metal allocations charged to its footprint.
#include <libproc.h>
#include <sys/resource.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    int pid = atoi(argv[1]);
    if (pid <= 0) return 2;
    struct rusage_info_v4 info = {0};
    while (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&info) == 0) {
        printf("%llu %llu %llu\n", (unsigned long long)info.ri_resident_size,
               (unsigned long long)info.ri_phys_footprint,
               (unsigned long long)info.ri_lifetime_max_phys_footprint);
        fflush(stdout);
        usleep(50000);
    }
    return 0;
}
