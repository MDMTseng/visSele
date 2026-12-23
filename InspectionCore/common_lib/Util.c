#include "common_lib.h"
#include "logctrl.h"
#include <stdexcept>
#include <stdlib.h>
#include <unistd.h>
#ifdef _WIN32
#include <io.h>      // _commit
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h> // MoveFileExA
#endif

int getDataFromJsonObj(cJSON * obj,void **ret_ptr)
{
  if(obj==NULL)
  {
    return cJSON_Invalid;
  }

  if(obj->type & cJSON_Number)
  {
    *ret_ptr=&obj->valuedouble;
    return cJSON_Number;
  }

  if(obj->type & cJSON_String)
  {
    *ret_ptr=obj->valuestring;
    return obj->type;
  }

  if(obj->type & cJSON_Array)
  {
    *ret_ptr=obj;
    return obj->type;
  }

  if(obj->type & cJSON_Object)
  {
    *ret_ptr=obj;
    return obj->type;
  }

  if (obj->type & (cJSON_True|cJSON_False) ) {
    *ret_ptr=obj;
    return obj->type;
  }
  return cJSON_Invalid;
}
int getDataFromJsonObj(cJSON * obj,int idx,void **ret_ptr)
{
  cJSON *tmpObj = cJSON_GetArrayItem(obj,idx);
  return getDataFromJsonObj(tmpObj,ret_ptr);
}
int getDataFromJsonObj(cJSON * obj,const char *name,void **ret_ptr)
{

  cJSON *tmpObj = cJSON_GetObjectItem(obj,name);
  return getDataFromJsonObj(tmpObj,ret_ptr);
}

int getDataFromJson(cJSON * obj,const char *path,void **ret_ptr)
{
  if(obj==NULL)return cJSON_Invalid;
  // if(path==NULL || path[0]=='\0')return cJSON_Invalid;
  if(path[0]=='[')
  {
    return getDataFromJson(obj,path+1,ret_ptr);
  }



  void *dummy_target;
  if(ret_ptr==NULL)
  {
    ret_ptr=&dummy_target;
  }
  char buff[64];//HACK no check
  //strcpy also writes the terminator, so a path of exactly sizeof(buff)
  //characters would put 65 bytes into a 64-byte buffer. Reject == too.
  if(strlen(path)>=sizeof(buff))return -1;
  strcpy(buff,path);
  int i=0;
  char endType;
  for(i=0;i<sizeof(buff);i++)
  {
    if(i==sizeof(buff)-1)return cJSON_Invalid;
    endType = path[i];
    if(endType=='.' || endType == '[' || endType == ']' || endType == '\0')break;
    buff[i]=endType;
  }
  if(i==0)
  {
    *ret_ptr = obj;
    return obj->type;
  }
  buff[i]='\0';
  int nameLength = i;
  const char *nextSection = path+(i+((endType=='\0')?0:1));

  //printf("%s  %s  %s  obj->type:%d\n",buff,path,nextSection,obj->type);
  cJSON * curobj=obj;
  switch(endType)
  {
    case '.':
    {
      cJSON * getobj=NULL;
      int obj_type = getDataFromJsonObj(curobj,buff,(void**)&getobj);
      if( !(obj_type&cJSON_Object) )
      {
        return cJSON_Invalid;
      }
      return getDataFromJson(getobj,nextSection,ret_ptr);
    }
    break;
    
    case '[':
    {
      
      cJSON * getobj=NULL;
      int obj_type = getDataFromJsonObj(curobj,buff,(void**)&getobj);
      if( !(obj_type&(cJSON_Object|cJSON_Array)) )
      {
        return cJSON_Invalid;
      }
      return getDataFromJson(getobj,nextSection,ret_ptr);
    }
    break;
    
    case ']':
    {
      if(obj->type&cJSON_Array)
      {
        char * pEnd;
        long int idx = strtol (buff,&pEnd,10);
          
        cJSON * getobj=NULL;
        int obj_type = getDataFromJsonObj(curobj,idx,(void**)&getobj);
        if( !(obj_type&cJSON_Object) )
        {
          *ret_ptr = (void*)getobj;
          return obj_type;
        }
        int skipIdx = nextSection[0]=='.'?1:0;
        return getDataFromJson(getobj,nextSection+skipIdx,ret_ptr);
      }
      else if(obj->type&cJSON_Object)
      {
        if(buff[0]!='\"' || buff[nameLength-1] !='\"')
        {
          return cJSON_Invalid;
        }
        buff[nameLength-1]='\0';
        //buff++;
        nameLength-=2;

        cJSON * getobj=NULL;
        int obj_type = getDataFromJsonObj(curobj,buff+1,(void**)&getobj);
        if( !(obj_type&cJSON_Object) )
        {
          *ret_ptr = (void*)getobj;
          return obj_type;
        }
        return getDataFromJson(getobj,nextSection,ret_ptr);

      }
      else
      {
        return cJSON_Invalid;
      }
    }
    break;
    
    case '\0':
    {
      return getDataFromJsonObj(curobj,buff,ret_ptr);
    }
    break;
    default: return cJSON_Invalid;
  }
  return cJSON_Invalid;
}


void* JFetch(cJSON * obj,const char *path,int type)
{
  void* tmp_ptr=NULL;
  if(0!=(getDataFromJson(obj,path,&tmp_ptr)&type))
  {
    return tmp_ptr;
  }
  return NULL;

}



bool JFetch_BOOL(cJSON * obj,const char *path,bool default_value)
{
  void* tmp_ptr=NULL;
  int type = getDataFromJson(obj,path,&tmp_ptr);
  if(type==cJSON_True)
  {
    return true;
  }
  if(type==cJSON_False)
  {
    return false;
  }
  return default_value;

}

void* JFetEx(cJSON * obj,const char *path,int type)
{
  void *ptr = JFetch(obj,path,type);
  if(ptr == NULL)
  {
    char ExpMsg[100];
    sprintf(ExpMsg,"ERROR: JFetEx parse error, path:%s type:%d",path,type);
    throw std::runtime_error(ExpMsg);
  }
  return ptr;
}


// size_t zlibDeflate(uint8_t *dst,size_t dstLen, uint8_t *src, size_t srcLen,int effort)
// {
//     if(effort<0)effort=0;
//     if(effort>9)effort=9;

//     if(dst==NULL || src==NULL)return 0;

//     z_stream defstream;
//     defstream.zalloc = Z_NULL;
//     defstream.zfree = Z_NULL;
//     defstream.opaque = Z_NULL;
//     // setup "a" as the input and "b" as the compressed output
//     defstream.avail_in = srcLen; // size of input, string + terminator
//     defstream.next_in = (Bytef *)src; // input char array
//     defstream.avail_out = dstLen; // size of output
//     defstream.next_out = (Bytef *)dst; // output char array

//     // the actual compression work.
//     deflateInit(&defstream, effort);
//     deflate(&defstream, Z_FINISH);
//     deflateEnd(&defstream);

//     return (size_t)((char*)defstream.next_out-(char*)dst);
// }

// size_t zlibInflate(uint8_t *dst,size_t dstLen, uint8_t *src, size_t srcLen)
// {
//     if(dst==NULL || src==NULL)return 0;

//     z_stream infstream;
//     infstream.zalloc = Z_NULL;
//     infstream.zfree = Z_NULL;
//     infstream.opaque = Z_NULL;
//     // setup "a" as the input and "b" as the compressed output
//     infstream.avail_in = srcLen; // size of input, string + terminator
//     infstream.next_in = (Bytef *)src; // input char array
//     infstream.avail_out = dstLen; // size of output
//     infstream.next_out = (Bytef *)dst; // output char array


//     // the actual DE-compression work.
//     inflateInit(&infstream);
//     inflate(&infstream, Z_NO_FLUSH);
//     inflateEnd(&infstream);


//     return (size_t)((char*)infstream.next_out-(char*)dst);

// }




size_t RGB2Gray_collapse(uint8_t *dst_gray,size_t dstLen,uint8_t *src_rgb,size_t srcLen)
{
  if(srcLen%3!=0)return 0;
  if(dstLen*3<srcLen)return 0;

  for (int i = 0; i < srcLen; i += 3)
  {
    *dst_gray++=src_rgb[i];
  }
  return srcLen/3;
}

size_t Gray2RGB_uncollapse(uint8_t *dst_rgb,size_t dstLen,uint8_t *src_gray,size_t srcLen)
{
  if(dstLen<srcLen*3)return 0;

  dst_rgb+=srcLen*3-1;
  for (int i = srcLen-1; i >=0; i--)
  {
    *dst_rgb--=src_gray[i];
    *dst_rgb--=src_gray[i];
    *dst_rgb--=src_gray[i];
  }

  return srcLen/3;
}


size_t RGB2BW_collapse(uint8_t *dst_bw,size_t dstLen,uint8_t *src_rgb,size_t srcLen)
{
  if(srcLen%3!=0)return 0;
  if(dstLen*8*3<srcLen)return 0;

  uint8_t var=0;
  for (int i = 0; i < srcLen; i += 3)
  {
    var<<=1;
    var|=(*src_rgb==255)?1:0;
    src_rgb+=3;
    if((i&0x7)==0x7)
    {
      *dst_bw=var;
      dst_bw++;
    }
  }
  return srcLen/8/3;
}

size_t BW2RGB_uncollapse(uint8_t *dst_rgb,size_t dstLen,uint8_t *src_bw,size_t srcLen)
{
  if(dstLen<srcLen*8*3)return 0;

  uint8_t var=0;


  dst_rgb=&dst_rgb[srcLen*8*3-1];

  for (int i = srcLen-1; i>=0; i -= 1)
  {
    uint8_t var=src_bw[i];
    for(int j=0;j<8;j++)
    {
      uint8_t pixV=(var&0x01)?255:0;
      var>>=1;
      *dst_rgb--=pixV;
      *dst_rgb--=pixV;
      *dst_rgb--=pixV;
    }
  }



  return srcLen*8*3;
}


uint64_t sdbm(uint8_t* str)
{
    uint64_t hash = 0;
    int c;

    while (c = *str++)
        hash = c + (hash << 6) + (hash << 16) - hash;

    return hash;
}

machine_hash get_machine_hash()
{
  machine_hash hash_info={0};
  char* txt = ReadText("data/machine_info");
  if(txt)
  {
    char *ptr=txt;
    uint64_t hash = sdbm((uint8_t*)txt);
    free(txt);
    float minL = sizeof(hash)<sizeof(hash_info.machine)?sizeof(hash):sizeof(hash_info.machine);
    memcpy(hash_info.machine,&hash,minL);
  }
  return hash_info;
}

int CheckFileExistance(const char *filename)
{
  if( access( filename, F_OK ) == -1 ) {
    return -1;
  }
  return 0;
}

char* ReadText(const char *filename)
{
   char *buffer = NULL;
   int string_size, read_size;
   FILE *handler = fopen(filename, "r");

   if (handler)
   {
       // Seek the last byte of the file
       fseek(handler, 0, SEEK_END);
       // Offset from the first to the last byte, or in other words, filesize
       string_size = ftell(handler);
       // ftell returns -1 on error (e.g. the path is a directory): the +1
       // below would malloc 0 bytes and the '\0' write would overflow it.
       if (string_size < 0) { fclose(handler); return NULL; }
       // go back to the start of the file
       rewind(handler);

       // Allocate a string that can hold it all
       buffer = (char*) malloc(sizeof(char) * (string_size + 1) );
       if (buffer == NULL) { fclose(handler); return NULL; }

       // Read it all in one operation
       read_size = fread(buffer, sizeof(char), string_size, handler);

       // fread doesn't set it so put a \0 in the last position
       // and buffer is now officially a string
       buffer[read_size] = '\0';

       /*if (string_size != read_size)
       {
           // Something went wrong, throw away the memory and set
           // the buffer to NULL
           free(buffer);
           buffer = NULL;
       }
       */
       // Always remember to close the file.
       fclose(handler);
    }

   return buffer;
}

uint8_t* ReadByte(const char *filename,int *length)
{
   if(!length)return NULL;
   uint8_t *buffer = NULL;
   int buf_size, read_size;
   FILE *handler = fopen(filename, "rb");

   if (handler)
   {
       // Seek the last byte of the file
       fseek(handler, 0, SEEK_END);
       // Offset from the first to the last byte, or in other words, filesize
       buf_size = ftell(handler);
       // Same guards as ReadText: -1 from ftell would malloc (size_t)-1 -> NULL
       // and fread(NULL,...) is UB.
       if (buf_size < 0) { fclose(handler); return NULL; }
       // go back to the start of the file
       rewind(handler);

       // Allocate a string that can hold it all
       buffer = (uint8_t*) malloc(sizeof(uint8_t) * (buf_size) );
       if (buffer == NULL) { fclose(handler); return NULL; }

       // Read it all in one operation
       read_size = fread(buffer, sizeof(uint8_t), buf_size, handler);

       if (buf_size != read_size)
       {
           free(buffer);
           buffer = NULL;
       }
       *length=buf_size;
       // Always remember to close the file.
       fclose(handler);
    }

    return buffer;
}


cJSON* ReadJson(const char* filename)
{
  char* fileContent=ReadText(filename);
  if(fileContent==NULL)return NULL;
  
  cJSON *sl_json = cJSON_Parse(fileContent);
  free(fileContent);   // ReadText mallocs; delete on it is UB (same fix as SaveJson)
  return sl_json;
}





int WriteBytesToFile(uint8_t *data,size_t dataL,const char* path)
{

  FILE *write_ptr = fopen(path, "wb"); // w for write, b for binary
  if (write_ptr != NULL)
  {
    // Both fwrite AND fclose are checked: ENOSPC routinely surfaces only at
    // fclose (the last buffered block), and the old code reported success as
    // long as the file merely opened -- a truncated def with a green ACK.
    size_t nw = fwrite(data, dataL, 1, write_ptr);
    int cl = fclose(write_ptr);
    if ((dataL > 0 && nw < 1) || cl != 0)
      return -1;
    return dataL;
  }
  return -1;
}

// Durable variant: write to <path>.tmp~, flush + fsync, then rename over the
// original. WriteBytesToFile truncates the destination the moment it opens,
// so disk-full or a crash mid-write DESTROYS the previous content; here the
// old file stays intact until the new bytes are safely on disk. (On Windows
// rename() refuses an existing target, so the old file is removed first --
// a small non-atomic window, but the data is already fsynced by then.)
int WriteBytesToFileAtomic(uint8_t *data,size_t dataL,const char* path)
{
  char tmp[1024];
  if (snprintf(tmp, sizeof(tmp), "%s.tmp~", path) >= (int)sizeof(tmp))
    return -1;
  FILE *f = fopen(tmp, "wb");
  if (f == NULL) return -1;
  size_t nw = fwrite(data, dataL, 1, f);
  if (dataL > 0 && nw < 1) { fclose(f); remove(tmp); return -1; }
  if (fflush(f) != 0) { fclose(f); remove(tmp); return -1; }
#ifdef _WIN32
  // _commit is the Windows fsync. Without it the "durable" path was
  // fflush-only ON THE DEPLOYED PLATFORM: data in the OS cache, old file
  // already replaced below -- a power cut could lose both. (Process crash was
  // always fine; power loss was not.)
  if (_commit(_fileno(f)) != 0) { fclose(f); remove(tmp); return -1; }
#else
  if (fsync(fileno(f)) != 0) { fclose(f); remove(tmp); return -1; }
#endif
  if (fclose(f) != 0) { remove(tmp); return -1; }
#ifdef _WIN32
  // One step, because rename() does not replace on Windows. Removing <path>
  // first and then failing to rename lost BOTH copies: the old one was gone and
  // the error path deletes the new one.
  if (!MoveFileExA(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
  { remove(tmp); return -1; }
#else
  if (rename(tmp, path) != 0) { remove(tmp); return -1; }
#endif
  return dataL;
}


int SaveJson(cJSON* json,const char* path)
{
  if(json==NULL)return -1;
  char*jsonStr = cJSON_Print(json);
  if(jsonStr==NULL)return -1;
  int ret = WriteBytesToFile((uint8_t*)jsonStr,strlen(jsonStr),path);
  free(jsonStr);   // cJSON_Print mallocs; delete on it was UB
  return (ret<0)?-1:0;
}



double JFetch_NUMBER_ex(cJSON * obj,const char *path,double defaultNumber){
  double* pn=JFetch_NUMBER(obj,path);
  if(pn)return *pn;
  return defaultNumber;
}


std::string JFetch_STRING_ex(cJSON * obj,const char *path,std::string default_str)
{
  
  char* pstr=JFetch_STRING(obj,path);
  if(pstr)return std::string(pstr);
  return default_str;
}



std::vector<std::string> JFetch_STRING_ARRAY_ex(cJSON * obj,const char *path, bool* isExist)
{
  if(isExist)
  {
    *isExist=false;
  }
  std::vector<std::string> ret;
  cJSON* pstr=JFetch_ARRAY(obj,path);
  if(pstr)
  {
    int size=cJSON_GetArraySize(pstr);
    for(int i=0;i<size;i++)
    {
      ret.push_back(cJSON_GetStringValue(cJSON_GetArrayItem(pstr,i)));
    }
    if(isExist)
    {
      *isExist=true;
    }
  }
  return ret;
}


std::vector<float> JFetch_NUMBER_ARRAY_ex(cJSON * obj,const char *path, bool* isExist)
{
  if(isExist)
  {
    *isExist=false;
  }
  std::vector<float> ret;
  cJSON* pnum=JFetch_ARRAY(obj,path);
  if(pnum)
  {
    int size=cJSON_GetArraySize(pnum);
    for(int i=0;i<size;i++)
    {
      auto item=cJSON_GetArrayItem(pnum,i);
      if(item==NULL)continue;
      if(cJSON_IsNumber(item))
      {
        ret.push_back((float)item->valuedouble);
      }
    }
    if(isExist)
    {
      *isExist=true;
    }
  }
  return ret;
}

double DFetch_NUMBER_ex(cJSON *dSrc,char* path,double fallback,cJSON *dictSrc)
{ 
  if(dSrc==NULL)return fallback;

  void* tmp_ptr=NULL;
  int type= getDataFromJson(dSrc,path,&tmp_ptr);
  // LOGE("getDataFromJson:%d",type);
  if(type==cJSON_Number)
  {
    return *(double*)tmp_ptr;
  }
  // LOGE("dictSrc:%p",dictSrc);
  if(dictSrc==NULL)return fallback;
  if(type==cJSON_String)
  {
    char *dictKey=(char*)tmp_ptr;
    // LOGE("dictKey:%s",dictKey);
    return JFetch_NUMBER_ex(dictSrc,dictKey,fallback);
  }
  return fallback;
}


int DFetch_TFN(cJSON *dSrc,char* path,int fallback,cJSON *dictSrc)
{ 
  if(dSrc==NULL)return fallback;

  void* tmp_ptr=NULL;
  int type= getDataFromJson(dSrc,path,&tmp_ptr);
  LOGE("getDataFromJson:%d",type);
  if(type==cJSON_True)
  {
    return 1;
  }

  if(type==cJSON_False)
  {
    return 0;
  }
  if(dictSrc==NULL)return fallback;

  if(type==cJSON_String)
  {
    char *dictKey=(char*)tmp_ptr;
    return DFetch_TFN(dictSrc,dictKey,fallback);
  }

  return fallback;


}



int JFetch_TFN(cJSON *dSrc,char* path,int fallback)
{ 
  return DFetch_TFN(dSrc,path,fallback,NULL);
}